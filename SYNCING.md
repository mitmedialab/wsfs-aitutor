# Syncing: how typed text is kept

This is for whoever changes the code that carries typing from an editor to the
database and to other people's screens. It takes about 20 minutes to read. It
assumes Python, TypeScript, and that you know what a
[Yjs](https://docs.yjs.dev) document is. It says how the code fits together,
what must stay true of it, and how to look into a report of lost or doubled
text.

It doesn't repeat what these say:

- [COLLABORATION.md](COLLABORATION.md): how a browser is let into a file's room,
  carets, and what people see [when the host is away](COLLABORATION.md#when-the-host-is-away).
- [hocuspocus/README.md](hocuspocus/README.md): how the documents' host is run
  and tested.
- [tour/guide/02-saving.md](tour/guide/02-saving.md): the outbox, the server's
  one-write-at-a-time rule, and history, beside recordings of the app.

**The rule all of it serves: nobody loses what they typed, and what somebody saw
when they saved can always be read back.**

## The idea

Three programs share the work.

- **The browser** has its own copy of the file's Yjs document, in memory and on
  its computer's disk. An editor is bound to that copy.
- **The documents' host** ([`hocuspocus/`](hocuspocus)), a small Node service,
  merges what everybody types in a file and sends it to each other. It keeps
  nothing on a disk.
- **The backend**, in Python, keeps files, their versions, and who may open
  them. It keeps each document too, as bytes that it never reads.

**Two questions are kept apart.**

*What did this person's screen say?* A **save** answers that. It is the exact text
on its author's screen, stored to the letter under an id the browser made. Nobody
else's typing changes it, and it is kept whatever becomes of it. A snapshot
names saves.

*What does the file say?* The newest version (the **head**) answers that. It is the
newest save or write whose author knew the head before it. Where people typed at
once, it is what the host says their merged document says, once they pause.

**Merging is Yjs's work, and is done on characters, never on two people's
texts.** Yjs gives each character an identity (a client id and a number) as it is
typed. Merge two documents, and characters both have are there once, a deleted one
stays deleted, and it makes no difference in what order, how late or how often
anything arrives. So whoever has something somebody else lacks simply sends it,
and typing may reach the host twice, by the websocket and by the backend.

What can go wrong is a **second set of characters for one text.** Two documents
made separately from the same text, once merged, say everything twice. So a
document has a name, everybody who begins the document of that name makes the very
same characters, and nothing of a document of another name is ever merged into it.

**One thing compares texts:** a program, the tutor or a restored version has a
whole text and no characters. What it changed is worked out once, on the backend
([`merge.py`](backend/wsfs/merge.py)), and made in the document by the host.

## The words

- **File.** What the backend stores: an append-only list of versions in
  Postgres (`wsfs_text_content`).
- **Version.** What the file said at one moment. Its id is the **transaction**
  id, which the browser makes before it sends anything. So the same write can be
  sent twice and be stored once. A version the host brought about has an id the
  backend made.
- **Head.** The newest version: what the file says now.
- **Document.** The file's Yjs document (`wsfs_documents`: its name, its bytes
  and their revision). A file that nobody has opened in an editor has none.
- **Document's name.** The id of the version the document began at.
- **Seed.** What a document says before anybody types in it: that version's text.
- **Room.** Where the host serves one document, named `{file}-{document}`
  (`name_room` in [`host.py`](backend/wsfs/host.py), `nameRoom` in
  `room.svelte.ts`). In the browser, `Room` is the class that has one open file's
  document, whether or not the host can be reached.
- **Save.** What a browser sends of an open file: the text on screen, and a Yjs
  update (`Save` in [`contract.py`](backend/wsfs/contract.py)).
- **Kept beside the file.** What becomes of a save whose author had not seen the
  head. It is answered `{"rejected": false, "draft": true}`, can be read by its id
  like a version, and never becomes what the file says.
  A file's History leaves it out ([`history.py`](backend/wsfs/history.py)).
- **Update.** The characters a save carries. The backend keeps them
  (`wsfs_document_updates`) until the host says that it has them.
- **Write.** A whole text, for a file that is written from outside its document:
  by a program, the tutor, a restored version (`Write`).
- **Outbox.** The browser's queue of writes and saves the server hasn't answered
  or the stream hasn't brought back yet, in IndexedDB.
- **Draft.** A text a browser asks to have kept and not applied (`Workspace.keep`):
  what an editor showed as its file was deleted, became bytes or got another
  document. It is in its author's history.

## The path of one keystroke

```mermaid
flowchart LR
  E[Editor] <--> D[This browser's Y.Doc]
  D <-->|characters, at once| H[Documents' host]
  H <--> D2[Other browsers]
  D -->|the text on screen, and characters, after a pause| O[Outbox] --> B[Backend] --> P[(Postgres)]
  H <-->|the document, its text, and what waits| B
  B -->|which version the file is at| D2
```

### Into the document

1. Monaco changes its model. `EditorBinding`
   ([`binding.ts`](frontend/src/lib/editors/code/binding.ts)), made in
   [`Editor.svelte`](frontend/src/lib/editors/code/Editor.svelte), puts the
   change into the room's `Y.Text`.
2. The document's update goes to this computer's disk: `persist` in
   [`collaborator.ts`](frontend/src/lib/workspace/collaborator.ts), in
   IndexedDB.

A file of JSON (cards, a notebook, a whiteboard) goes the same way. Its editor
writes into the same `Y.Text`, through [`lib/json`](frontend/src/lib/json) or
the whiteboard's `text-records.ts`. It does one thing more. When people change
one place at once, characters can merge into JSON that doesn't read, so each
browser **settles** the text: it deletes the side that lost, and what is left of
things that were removed. Every browser picks the same characters
([`settle.ts`](frontend/src/lib/json/settle.ts)). Apart from the tidying
of a molecule's bonds, this is the only code in the browser that takes out text
without anybody asking. Rules 14 and 15 say what it must leave.

### To a second person's screen

The provider in
[`collaboration/hocuspocus.ts`](frontend/src/lib/workspace/collaboration/hocuspocus.ts)
sends the update to the host at once, and the host sends it to everybody in the
room. Their provider puts it in their document, and their `EditorBinding` in their
editor. The backend has no part in this.

### To Postgres, as a save

Meanwhile, in the browser that was typed in:

3. `UserEdits` in [`edits.ts`](frontend/src/lib/workspace/edits.ts) watches the
   same editor. It tells the person's own edits from everybody else's, and
   reports the first kind only.
4. `SharedTextFile.#watchEdits` in
   [`open-file.svelte.ts`](frontend/src/lib/workspace/open-file.svelte.ts) marks
   the file `dirty` and sets `typingDebouncer`: half a second after the last
   key, and at least every two seconds.
5. `SharedTextFile.store` asks `Room.send`, which asks `RoomStore.send` in
   [`room-store.ts`](frontend/src/lib/workspace/room-store.ts). `RoomStore.#typed`
   says what is on screen now:

   | In the save | What it is |
   |---|---|
   | `content` | the text on screen, all of it, whoever typed it |
   | `document` | the name of the document it was typed in |
   | `content_version` | the newest version of the file that this document is known to have |
   | `update` | the characters the backend isn't known to have (`#beyond`), whoever typed them |
   | `origin` | what the save was made for |
   | `live` | the host has all of this document already |

   `origin` is said by whoever causes the save: `typing` for a pause, `run` and
   `question` for the save a run or a question to the tutor makes of what is in no
   version yet (`submitSnapshot` in
   [`snapshot.ts`](frontend/src/lib/workspace/snapshot.ts)), and `leaving` as the
   file or the page is closed. It waits in the outbox, and in what a page leaves on
   its computer, with the save it belongs to. So a save sent after a reload still
   says why it was made. *Tests:* `SharedTextFile.SaysWhyItWasMade`
   (`open-file.svelte.ts`) and `connect.save.BehindAnother` (`mutations.ts`).

6. `save` in [`mutations.ts`](frontend/src/lib/wsfs/mutations.ts) mints the
   transaction and gives the save to `Pump.write` in
   [`writes.ts`](frontend/src/lib/wsfs/writes.ts), which puts it in the outbox and
   sends one per file at a time.
7. `POST /transactions` reaches `apply_within` in
   [`main.py`](backend/wsfs/main.py). `open_submission` locks the workspace's
   row. `_apply_save` in [`service.py`](backend/wsfs/service.py) does the rest,
   in one transaction:
   - If `content_version` is the head, the text is a new version, and the head.
   - If it isn't, the text is kept beside the file (`_keep_beside`).
   - Either way the update is kept for the host (`documents.hand_in`).
8. Once that is committed, `Submission.commit` tells the host to come for the
   update (`pull`), if the save was not `live` or was kept beside. Nobody waits
   for that. A `pull` that doesn't arrive is made up for: the host asks what is
   waiting as it starts and every 30 seconds (`LiveDocuments.sweep`).

So a save needs no host, and never waits for one.

### To Postgres, as the document

9. The host stores each document it has open: a second after the last change, and
   every five seconds while people go on typing (`TIMING` in
   [`documents.ts`](hocuspocus/src/documents.ts)). It also stores when the last
   person leaves, and as it is stopped. A store is a `PUT` to
   [`internal_documents.py`](backend/routes/internal_documents.py) of the
   document's bytes, its text, how far through the waiting updates it has come
   (`absorbed`), and whether anybody is typing (`quiet`).
10. `hold_document` in `service.py` stores the bytes, and lets go of the updates
    they have. If it is `quiet` and the text isn't what the file says, the text
    becomes a version, by whoever typed last.

    It makes no version while an update waits that the host hasn't got: the file
    would lose what somebody just saved. The answer has those updates. The host
    takes them in and stores again.

When one person types alone, their saves are the versions, and the host's text is
the same: it adds none. When two type at once, one save is the head, another is
kept beside, and a second after they pause the host's text is the version that has
both.

### Everybody hears

11. The workspace's stream tells every browser that the file has a new version,
    and which document it has. `applyEvent` in
    [`workspace.ts`](frontend/src/lib/wsfs/workspace.ts) updates the browser's
    view, and takes the save out of the outbox if it was its own. A save kept
    beside makes no event: its answer takes it out.
12. `Room.hear` in
    [`room.svelte.ts`](frontend/src/lib/workspace/room.svelte.ts) notes the
    version (`RoomStore.hear`). A page that is connected to the host gets the
    characters from there. A page that isn't asks the backend for the document
    (`Room.catchUp`).

### A write from outside

A program, the tutor and *Restore* have a text, and the version they read it at.
In `_apply_write`:

- **A file with no document** just gets the text as its next version.
- **A file with a document** needs the host. `_merge_with_document` asks it what
  the document says now (`read`), and works out with `merge` what the writer
  changed and where that goes in it. The host makes those edits (`edit`), in the
  document as `read` gave it, and merges the outcome into the live one. So what is
  typed in between is in nobody's way. Each edit names its write's transaction,
  and the host makes one it has made already no second time, so that asking again
  after a lost answer doubles nothing.
- **The writer's text is a version as they wrote it.** Where the document says
  something else then, because somebody was typing, that is a second version
  straight after, which `merges` the first.
- **Bytes over a text** end the document (`documents.end`), and everybody is
  put out of its room.

`read` and `edit` are asked while the workspace is locked. So the host asks the
backend nothing as it answers them, and waits for nothing that may be waiting for
that lock (`LiveDocuments.read`). The backend sends along what it has stored.

**If the host doesn't answer,** such a write can't be made, and the backend stores
nothing of it: `HostAway`, answered 503. A browser's outbox sends it again.
In an `initialize`, it is left unanswered, with whatever goes on from it, and the
workspace opens all the same (`Unanswered` in `main.py`). The host isn't asked
again for the rest of that outbox (`Unreachable` in `host.py`), so one that hangs
is waited for once (`test_a_host_that_hangs_is_waited_for_once`). The tutor is
told that the file may or may not have been written, and to read it before it
writes it again: if only the answer was lost, the change is in the document, and
soon in the file.

## Opening a file

`Room.#open` goes in this order:

1. **Which document?** The one this computer has a copy of, or the one the server
   said the file has, or, where nobody has opened it, the one named after the
   version it is at (`Rooms.documentOf`).
2. **This computer's copy** is read into it (`persist`).
3. **The seed.** With no copy, and the file still at the version the document is
   named after, the document begins here (`seedOf` in
   [`seed.ts`](frontend/src/lib/workspace/seed.ts)). Nobody has to be asked. The
   host makes the same characters (`buildSeed` in
   [`seed.ts`](hocuspocus/src/seed.ts)), because both take the client id from the
   document's name. A test on each side holds the same bytes.
4. **If that says what the file says,** the room is `ready`: an editor is bound to
   it and may be typed in. If the copy says something else, the backend gets a
   second and a half to answer first.
5. **`POST /documents/{entry}`** brings all that the backend has of the document:
   its bytes or its seed, and the updates that wait for the host. It is asked
   until it is answered (`catchUp`). Without a copy or a seed the room is
   `ready` only now. If the file has another document, the page goes on in that
   one (`Rooms.goOnIn`).
6. **`Room.#letIn`** joins the host's room, for as long as the file is open. The
   provider connects when it can, and then each has what the other has.

The backend writes the document's row when a save or the host first names it
(`documents.begin`), and only if it is named after the head. Any other name is
refused.

## A snapshot

A snapshot says what one person was looking at as they ran a program or asked the
tutor: for each file, one version. **That version says exactly what their screen
said, whoever had typed it.**

1. `createSnapshotTaker` in
   [`snapshot.ts`](frontend/src/lib/workspace/snapshot.ts) goes through the open
   files in one pass. Where the person has typed, or the screen says something
   that the file's version doesn't (`SharedTextFile.isAtItsVersion`: a classmate's
   last word, say), it saves the file there and then. It has the save's id at
   once, and waits for nothing.
2. `Workspace.snapshot` in [`snapshots.ts`](frontend/src/lib/wsfs/snapshots.ts)
   names that save, or the newest one still in the outbox, or the version the
   file is at. It queues the snapshot there and then, in the outbox like anything
   else, so it outlives an outage and the page. It may reach the server before the
   saves it names. Only the create of a file it names always goes first.
3. The server takes any version it knows, applied, kept beside or refused, and
   reads each back to the letter ([`resolve.py`](backend/wsfs/resolve.py)). One
   that hasn't arrived stays named and is said not to have come, with no other
   version shown in its place ([`records.py`](backend/wsfs/records.py)).

A save is spent once. One that was kept beside and is sent again is answered the
same and doesn't become the head (`_is_kept_already`). Somebody who may only read
saves nothing: their snapshots name the version the file is at.

## Where the truth is

The newest typing is always in a document in somebody's browser first. This is
who else has it, and how each state ends.

| State | Who has the newest text | What a save does | How it ends |
|---|---|---|---|
| **Not open yet.** The backend hasn't answered, and this computer has neither a copy nor the document's first text. The editor shows the file's text and takes no typing. (A whiteboard or notebook says "Opening…".) | The file. | | The document comes. |
| **Live.** The ordinary state. | The host. The file is at most about two seconds behind. | Becomes the head, or is kept beside. | |
| **Host away, backend here.** | This browser, and the backend, which has each save's text and characters. Others see it when it is saved. | The same. If it was kept beside, the page takes in what the backend has and saves again, and that says what both make (`RoomStore.look`). | The provider reconnects by itself. The host takes in what waited. |
| **Backend away, host here.** | The host, and each browser. | Waits in the outbox, tried again after half a second, up to every 30. | The saves land in their order. The host tries its store again until it is taken, and puts no document down before that. |
| **Both away.** | This browser: the document, IndexedDB and the outbox. | Waits in the outbox. | The same. If the tab was closed, the next visit opens the file on this computer's copy, and sends the outbox and whatever is in no save. |
| **Tab closed in the middle of sending.** | Whatever had it as the page went: see below. | Sent once more by `rescue`. | The next page to open the workspace on that computer finishes it. |
| **Host killed.** | Each browser that has the file open, and the backend, up to the last store and every save. | The same. | The host starts with what is stored and what waits. Each browser brings what it lacks. |
| **Backend set back** to a backup. | The browsers, for what was typed since. | Kept beside, since the version it names is unknown. | The page counts nothing as stored until the backend has said what it has, and brings the rest (`RoomStore.send`). |
| **Backend set back to before the file was made.** | The browsers that have it open. | Refused: there is no such file. | Each of those browsers makes the file again from its text, and one file comes of all that (rule 19). |
| **The file has another document.** Bytes were written over the text and then text again, or a backup from before the document was put back. | The file. What this browser had, and the file doesn't say, is in its author's history. | Refused, and its text kept. | The page goes on in the new one, and says that something is in the file's history (`Rooms.goOnIn`). |
| **The file was deleted.** | The host and the backend, for as long as somebody types on. What was on screen is a draft too (`Room.standDown`). | Refused, its text kept, and its characters kept for the host. | The person closes the file. If it is brought back, what was typed since is in it (`_apply_undelete`). |
| **Bytes were written over the text.** | The file. What was on screen is kept as a draft (`Room.standDown`). | Refused, and its text kept. | Final. The person closes the file. |

**A tab that is closed.** `keepOnLeaving` in
[`leaving.ts`](frontend/src/lib/workspace/leaving.ts) hears two events. When the
page is hidden, it makes an ordinary save, because the page may come back. When
the page goes (`pagehide`), nothing that needs a later turn of the event loop
can be relied on, IndexedDB included. So `RoomStore.rescue` puts the save that the
server has not answered for in `localStorage`
([`stash.ts`](frontend/src/lib/wsfs/stash.ts)), and sends the same in a request
that outlives the page (`rescue` in
[`rescue.ts`](frontend/src/lib/wsfs/rescue.ts)). The next visit sends the note
again, until it is answered (`recover`). It carries the same id, so it is taken
once. One for a file that the server doesn't have is kept for two weeks.

## What must always hold

Each rule names the code that keeps it and a test that fails without that code.
A backend test is a function in `backend/wsfs/__tests__/`. A frontend test is a
type at the end of the file named, for example `Rooms.OpenWhatNobodySaved` in
`rooms.ts`. A test of the host is in `hocuspocus/test/`.

**Two rules are over all the others:**

- **A. Every save's stored text is what that screen said at that moment,** letter
  for letter, whatever becomes of the save.
- **B. Every word typed is in the file, in its document and on every screen,
  once,** when all is quiet, whatever was away meanwhile. A word somebody deleted
  is in none of them.

**Three tests hold both of them to afternoons at random,** with everything going
wrong and every word typed numbered, so that each can be counted in the end:

| Test | What is real in it | More of it |
|---|---|---|
| [`bad-afternoons.harness.ts`](frontend/src/lib/workspace/bad-afternoons.harness.ts), run by `Rooms.BadAfternoons` | the browser's code | `AFTERNOONS=200` |
| [`afternoons.test.ts`](hocuspocus/test/afternoons.test.ts) (rule B alone) | the host, and the provider browsers join with | `AFTERNOONS=200` |
| [`protocol.py`](backend/wsfs/__tests__/protocol.py) | the backend and its database | `PROTOCOL_SEEDS=0-400` |

What isn't real in one is a small model of what is real in another. `protocol.py`
also breaks the backend in seven ways and checks that it notices
(`test_it_notices`).

### The author's text

1. **A save's text is stored as it was sent, and nothing waits for anybody else's.**
   `_apply_save` diffs it to the head only to store it small. What is refused is
   kept the same way (`decline`, [`refusals.py`](backend/wsfs/refusals.py)).
   *Tests:* `test_a_save_by_somebody_who_saw_the_newest_version_is_what_the_file_says_to_the_letter`,
   `test_a_save_by_somebody_behind_is_kept_beside_to_the_letter`,
   `test_a_save_that_is_refused_is_kept_to_the_letter` and
   `test_many_saves_in_a_row_beside_the_file_each_read_back` (`saves.py`),
   `test_a_screen_is_never_replaced_by_what_the_host_says` (`documents.py`),
   `test_kept_texts_read_back_as_sent_whenever_their_create_lands` (`refused.py`).
   *One exception:* Postgres can hold neither U+0000 nor half of a surrogate
   pair. Each is stored as `�` (`storable` in
   [`storable.py`](backend/utils/storable.py)).
2. **A save is the head only if it names the head.** Whoever had not seen what the
   file says would otherwise take out what they never saw. It is no failure for
   its author, and nobody is told of one.
   *Tests:* `test_the_head_is_the_newest_that_knew_the_one_before` (`documents.py`),
   `test_two_processes_cannot_both_win_one_version` (`two_writers.py`),
   `connect.save.KeptBeside` (`mutations.ts`), `Room.TypedAtOnce`
   (`room.svelte.ts`).
3. **A snapshot names what was on screen,** a classmate's last word included.
   *Tests:* `createSnapshotTaker.NamesTheScreen` (`snapshot.ts`), and
   `e2e/browser/snapshot-on-screen.mjs`. With no connection, or if the page dies:
   `connect.snapshot.WithNoConnection` (`snapshots.ts`). From two tabs:
   `persistenceMechanism.SavesOfTwoTabs` (`indexed.ts`).

### The document

4. **A document has a name, and characters of two documents never meet.** The name
   is the version it began at, and whoever begins it makes the same characters. It
   is part of the room's name and of the browser's copy's (`copyName` in
   `collaborator.ts`), and is said in every save. **The backend refuses a save and
   a store of another document** (`_is_of_its_document`; `load_document` and
   `store_document` in `main.py`). That check alone keeps the file from ever
   saying its text twice, whatever a browser does. A browser that learns of
   another document merges nothing: it goes on in the new one, and keeps what it
   had and the file doesn't in the author's history (`Rooms.goOnIn`).
   *Tests:* `seedOf.SameAsHocuspocus` (`workspace/seed.ts`), `seed.test.ts`
   (the host), `test_everybody_begins_a_document_with_the_same_characters`,
   `test_two_who_begin_a_document_at_once_have_the_same` and
   `test_a_document_ends_with_the_text_and_later_text_begins_another`
   (`documents.py`), `test_a_document_that_ends_takes_nothing_with_it`
   (`protocol.py`), `Room.AnotherDocument` and `Room.AnotherDocumentForAll`
   (`room.svelte.ts`), `persist.AnotherDocument` (`collaborator.ts`).
5. **What a browser hands in is stored with its save, and let go of only once the
   host's stored bytes have it.** One transaction has the text and the update.
   `documents.store` deletes the updates up to `absorbed`, and only together with
   a state that is newer than the one it has.
   *Tests:* `test_a_save_needs_no_host` (`saves.py`),
   `test_what_browsers_brought_waits_until_the_host_says_it_has_it`,
   `test_only_what_is_newer_is_stored` and
   `test_the_host_finds_what_it_was_not_told_of` (`documents.py`).
6. **The host's text becomes a version only when it has all that was saved.**
   `hold_document` makes none while an update waits, and `LiveDocuments.#store`
   stores again at once.
   *Tests:* `test_what_is_typed_is_a_version_once_it_is_quiet_by_whoever_typed_last`
   (`documents.py`), and "a store answered with what came meanwhile takes that in,
   and only then is there a version" (`service.test.ts`).
7. **The host puts no document down that the backend hasn't stored.** A store that
   fails is tried again, after a second and then up to every 30
   (`beforeUnloadDocument` and `#store` in `documents.ts`). As it is stopped it
   stores all of them, for 20 seconds at most. A document it loads with bytes is
   stored once as `quiet`, since whoever stored them may have died before they
   were a version.
   *Tests* (`service.test.ts`): "while the backend is away nothing is put down, and
   all of it is stored once it is back", "stopped, it stores what is open first",
   "what an earlier process stored and didn't live to make a version of is made one
   as the file is opened".
8. **A write from outside takes out nothing that its writer hadn't read.** `merge`
   works by whole lines. A line the writer took out goes, unless somebody
   typed in it since: then it stays, whole, beside what the writer put there. Two
   people's changes to one line are both made in it only when they touch different
   words (`_merge_line`). Compared letter by letter, `assert` typed over `pass`
   holds the old word's `ass`, and loses it when the tutor replaces that line.
   What the document holds already isn't put in again, even half typed.
   *Tests:* `test_nothing_anybody_typed_is_ever_lost`,
   `test_two_people_who_write_over_the_same_lines_have_each_line_whole` and
   `test_a_line_spelled_across_two_of_the_document_s_is_still_carried` (`merge.py`),
   `test_what_the_writer_wrote_and_what_others_typed_are_two_versions` and
   `test_what_is_typed_while_a_change_is_worked_out_is_in_nobody_s_way`
   (`outside_writes.py`), "a write from outside that is asked for again is made
   once" (`service.test.ts`).
9. **Places in a text are counted in UTF-16 units between the backend and the
   host,** as Yjs and browsers count, and Python doesn't (`_place_in_utf16`). The
   host takes whatever isn't text out of a document before it counts
   (`#tidy` in `documents.ts`), since that takes up a place that the string
   doesn't show.
   *Tests:* `test_edits_are_placed_where_yjs_counts_them` (`outside_writes.py`),
   "places in the text are counted once what is no text is out of it"
   (`service.test.ts`).
10. **Lines end with `\n` in a document,** whatever they end with in the file, since
    Monaco ends all lines of a model alike, and with one `\r` in the text everything
    typed below it would go in a character too early. Whatever is put into a
    document has `\n` first (`become` in `room-text.ts`; both `seed.ts`;
    `line_feeds` in the backend's `documents.py`), and the host takes out any other
    (`#tidy`). A file with `\r\n` keeps it until somebody writes it.
    *Tests:* `become.LineEnds` (`room-text.ts`), `EditorBinding.KeepsLineFeeds`
    (`editors/code/binding.ts`), `Room.FromWindows` (`room.svelte.ts`),
    `openFilesOverride.RowsFromAProgram` (`override.ts`),
    `test_a_program_s_line_ends_stay_out_of_the_document` and
    `test_a_file_from_windows_has_line_feeds_once_it_is_written`
    (`outside_writes.py`), "what no file may have is taken out of the document too"
    (`service.test.ts`).

### The browser

11. **Nobody types in a file before its document is here:** the backend's, or this
    computer's copy, or one that begins here. `Room.ready`, and
    `SharedTextFile.#show`, which lets the editor be typed in.
    *Tests:* `SharedTextFile.TypedInOnceItsDocumentIsHere` (`open-file.svelte.ts`),
    `Rooms.OpenedThroughAnOutage` (`rooms.ts`), `Room.ThisMachinesCopy` and
    `Room.OpensAtOnce` (`room.svelte.ts`).
12. **While the host is away, whatever the document has and the backend hasn't gets
    saved.** `RoomStore.#stored` is what the backend is known to have. What the
    document has beyond that is unsaved, whoever typed it, and nothing else decides
    it. It is worked out each time, so a save that is refused, or that nobody knows
    the fate of, has nothing to put back. Whoever made an edit saves it, and that
    alone can leave the file short: a page may die with its typing on a classmate's
    screen and in no save. So each page looks two to four seconds after the last
    change, and less and less often after that, up to every 15 to 30 seconds
    (`RoomStore.look`). **While the page is connected and the host has all it has,
    there is nothing to look for:** the host stores it. A page of somebody who may
    only read saves nothing. It says "Not all in the file" when neither the backend
    nor the host is known to have something on its screen.
    *Tests:* `RoomStore.Unsaved` and `RoomStore.AskedWithNoEnd`
    (`room-store.ts`), `describe.NotInTheFile` (`saved.ts`), `Room.LeftInTheMiddle`,
    `Room.ShutAgainAtOnce`, `Room.ManyType`, `Room.AnotherPagesTyping`,
    `Room.TypedWithNoService`, `Room.AfterTheServerWentBack`, `Room.NoService` and
    `Room.HeardAfterAnOutage` (`room.svelte.ts`),
    `Rooms.ClosedWithSomethingUnsaved`, `Rooms.OpenWhatNobodySaved` and
    `Rooms.OpenAfterTypingOffline` (`rooms.ts`).
13. **Only what differs is written into a document,** however much text lies
    between two changes: a program's write into an open file (`become` in
    `room-text.ts`, `deltaBetween` in `delta.ts`), and on the backend rule 8.
    Whatever is taken out and put back cuts the line of somebody who is typing
    there. An emoji is changed whole, never half of it, which would be stored as
    `�` (`commonEnds` in `common-ends.ts`).
    *Tests:* `deltaBetween.FarApart` (`delta.ts`), `commonEnds.InASharedText`
    (`common-ends.ts`), `become.LineEnds` (`room-text.ts`).
14. **Settling a JSON file never takes a whole item that nobody removed.** What
    is left of a removed shape or card can lie right against one that somebody
    just added, and make both unreadable. So whole items are found by their
    brackets, not by the parse (`whole-objects.ts`), and `settlement` in
    `settle.ts` leaves them alone (`Judge.spared`, and `recordsTaken` in the
    whiteboard's `settling.ts`). Nor does it take anything out of one that reads
    (`shouldDrop` there): a value two people once set together can look like
    what is left of the shape beside it. Where only the comma between two is
    missing, or one is there twice, whoever has the file open puts that right.
    In a notebook they also write the lines of a cell again where one lost its
    quotes: from the text, all of it. An empty cell keeps the quotes of one line,
    which hold what people type there at once (`linesOf`, `linesAfter`). A
    file that still doesn't read after that is left as it is. No browser writes
    a list, a cell or a shape again from what it last read, because what it
    can't recognize would be lost: a card whose `id` somebody is typing again
    looks just like a card that was removed. The editor says that the text
    doesn't read, and somebody puts it right there. One thing is filled in: a
    value that three people set at once, when settling has taken all three
    (`missingValue`).
    *Tests:* `TextRecords.AddedBesideLeftovers`,
    `TextRecords.DraggedThenNeighborRemoved`, `TextRecords.ComingBack`,
    `TextRecords.Soak`, `TextRecords.MissingCommas` and `TextRecords.SaidTwice`
    (`editors/whiteboard/text-records.ts`), `NotebookText.ClearedWhileTyped` and
    `NotebookText.NewCellTogether` (`editors/notebook/model.ts`), `DECK.Loss` (`editors/cards/format.ts`) and
    `MATRIX.Crowd` (`editors/matrix/format.ts`).
    A test's items must be written as the editor writes them. A made-up shape with
    its `id` first proves nothing about a real board, whose shapes begin with `x`.
    *Not covered:* the tree view of a plain JSON file, which has nothing to say
    what an item is, can lose one when several people change a list at once.
    The notebook has the rule too, but its tests pass without it.

15. **What people write one after another is never settled away, whether that is
    one person or several.** Somebody who types a line above an old one and then
    deletes the old one leaves the same traces in Yjs as two people of whom one
    typed into what the other removed. So a browser takes out what is left of
    something removed only within a minute of seeing something **cross**
    (`crossings.ts`): an insertion arrived whose author had not heard what had
    been done just there. The minute is each crossing's own.
    Yjs lets a browser be sure of that. The browser of whoever removed it sees it,
    does the settling, and the others hear of that as of any change. A property
    that didn't cross stays, whatever else is being settled.
    Two people who only remove or move neighboring cards leave nothing that
    crossed. A comma too many or a card twice is all that can come of it, and
    only those are put right because both have just changed the file.
    A file opened with something broken in it stays as it is, since it may be one
    person's unfinished line. Only two values typed into one gap are settled then.
    *Tests:* `settlement.OnePersonsLine`, `settlement.OnePersonsEdits`,
    `settlement.InTurn`, `settlement.LeftHalfWritten`,
    `settlement.LeftOpenAbove`, `settlement.LeftBroken`
    and `settlement.InAnyOrder` (`json/settle.ts`), `Crossings.AfterEdits`
    and `Crossings.RememberedAfter` (`json/crossings.ts`), `DECK.InTurn`,
    `DECK.HalfDone` and `DECK.EveryPair` (`editors/cards/format.ts`),
    `NotebookText.HalfWritten`, `NotebookText.HalfDone` and
    `NotebookText.Leftovers` (`editors/notebook/model.ts`), and
    `TextRecords.HalfDone` (`editors/whiteboard/text-records.ts`).
    *Not covered:* if the person who removed something closes the file before the
    other's typing arrives, nobody sees it cross, and what was typed stays where
    it landed. In the minute after something did cross, a piece of somebody's
    unfinished line can still be taken out while the text doesn't read. And when
    people change and move the same few cards faster than they hear each other, a
    few letters can be left between two cards that nothing takes out (`DECK.Soak`,
    `CircuitFile.Soak`). The text then doesn't read until somebody deletes them.

16. **An editor says what its shared text says, after every change to either.**
    `EditorBinding` in `binding.ts` looks, and puts right what differs. The two
    are matched by offsets, so once they differ by one character, all that is
    typed after it goes into the file beside where it was typed on the screen.
    The list of changes that Yjs gives for an event isn't enough to go by. Code
    that writes into the text as it hears of a change (`Moves`, when a card is
    moved while somebody types in it) has its own writing in that list, and is
    then reported a second time.
    *Tests:* `EditorBinding.MovedCard`, `EditorBinding.AnsweredWhileTyping` and
    `EditorBinding.ByteOrderMark` (`editors/code/binding.ts`).

### The queue and the server

17. **A write is judged by what it was made from.** It names the version its
    writer read, and is refused unless the file is still at it, or at the version
    that merged it (`_cas` and `_is_the_same_write` in `service.py`). One made on
    top of a save that was kept beside is out of date too, and says which version
    that save was typed on.
    *Tests:* `test_two_processes_cannot_both_win_one_version` (`two_writers.py`),
    `test_a_write_or_a_save_that_goes_on_from_one_kept_beside_is_behind_too`
    (`saves.py`), `connect.ownSaves.AfterASaveBeside` (`workspace.ts`).
18. **Each is applied once, however often it is sent.** `adjudicate` in
    `service.py` looks for its transaction first, among the versions and among the
    saves kept beside.
    *Test:* `test_a_save_sent_again_is_done_once` (`saves.py`).
    **Everybody hears of it, though its author got no answer.** A commit can land
    and its answer be lost. When the write is sent again, the streams are given
    the workspace's last change (`_tell_again` in `main.py`), and a stream that
    is behind it reads what it missed from the logs (`follow`).
    *Test:* `test_a_write_whose_commit_got_no_answer_is_told_to_everybody`
    (`saves.py`).
19. **A file the backend lost is made again, once.** A backup from before it was
    made was put back. Everybody who has it open makes it again
    (`createLostAgain` in `workspace.ts`), under the file's own id. So the first of
    a class makes the file, and the others are refused, and go on in that one. Who
    had something else on screen has that in their history then. A file that nobody
    has open is not made again.
    *Tests:* `test_a_file_that_everybody_makes_again_is_made_once` (`saves.py`),
    `Rooms.LostFile` (`rooms.ts`).
20. **One per file is on its way at a time, in the order they were made.**
    `drain` and `materialize` in `writes.ts`. The first waits for its file's
    creation. A write follows what its text was made from (`Made` in `outbox.ts`),
    written down the moment it is made, and nothing newer.
    For that to be true, whoever reads the file is shown the newest save made
    here from the moment it is made (`asShown` in `workspace.ts`).
    *Tests:* `pump.ChainOfTwo`, `pump.WaitsForCreate`, `pump.AcrossTheirs`
    (`writes.ts`), `connect.reconnect.TypedWhileAClassmateStored`,
    `connect.ownSaves.Reopened`, `connect.ownSaves.CutBetween` and
    `connect.ownSaves.BadAfternoons` (`workspace.ts`).
21. **What got no answer is sent again until it gets one.** `retryLater`
    in `writes.ts`. When the connection returns, the queue is presented in as
    many requests as it needs (`presentQueue` in `outbox.ts`): one that is too
    large is refused every time, and the workspace would never open again.
    *Tests:* `toPayload.RetryAlone` (`writes.ts`),
    `connect.ownSaves.MoreThanOneRequestCarries` (`workspace.ts`).
22. **Whatever is in the queue can be read again.** A write is stored as a
    difference only behind one that this page queued. One whose bytes couldn't be
    stored is taken out. One that is about to lose the write in front of it is
    stored whole first. A tab that takes a write out keeps the bytes that another
    tab's is a difference from (`amendOtherTabs` in `indexed.ts`).
    *Tests:* `pump.AdoptedTailIsNotChained`, `pump.StoreRefuses` and
    `pump.DiskFullOnTheWayOut` (`writes.ts`), `bytesWhileStoring.BehindAnotherTabs`
    (`indexed.ts`).
23. **`Rooms` knows the room an editor is bound to,** and never one that is being
    put down. Nobody would tell it of versions otherwise. When a file gets another
    document, its editors go to the new room at the same moment (`Room.next`).
    *Tests:* `Rooms.ReopenWhileClosing` (`rooms.ts`), `Room.AnotherDocument`
    (`room.svelte.ts`).

### The page goes

24. **What was typed is on this computer before a request is made for it.** The
    note, in `rescue`.
    *Tests:* `connect.rescue.Again` (`rescue.ts`), `Room.AsThePageGoes`
    (`room.svelte.ts`).
25. **What waits in a browser is for the person who typed it.** In a lab, one
    student after another uses the same computer. The outbox and the notes are
    kept under the workspace and the person (`keepUnder` in `kept.ts`), and the
    copies of documents under the person (`keepCopiesFor` in `collaborator.ts`).
    What waits is sent when that person opens the workspace there again. The
    next student to open it would send it as their own, or lose it where they may
    only read. A page that is still open when somebody else signs in in that
    browser is offered their token. It doesn't take it: it puts what was typed on
    the disk, under its own person, and opens again (`makeWay` in `api.ts`,
    `reopener` in `old-page.ts`).
    *Tests:* `keepUnder.SharedComputer` (`kept.ts`),
    `keepCopiesFor.SharedComputer` (`collaborator.ts`), `authorize.SomebodyElse`
    (`api.ts`).

## Known limits

- **The host remembers a write from outside for as long as its document is open,**
  the last fifty of them, and for ten seconds after it was asked about one that
  nobody has open. A write whose answer was lost and that is sent again after that,
  or after the host was started again, is worked out anew. `merge` leaves alone
  what the document says already, but a line that somebody typed in between may be
  there twice.
- **Two characters can't be stored** (rule 1): U+0000 and half of a surrogate
  pair are `�` in a stored save.
- **A host killed in the middle of a store.** If its `PUT` is still on its way as
  the next process starts and loads the older bytes, the next process may store
  over it. What is lost then is only what no save carried and no open page
  still has.
- **A line that somebody is typing in as a program writes the same line** may be
  there twice, once as each has it (rule 8).
- **A long file isn't sent in a request that outlives its page.** Browsers take
  64 KB of those from a page, and a save has the whole text and an update. One of
  60,000 bytes or more is sent the ordinary way as the page goes
  (`fitsKeepalive` in `rescue.ts`), and otherwise by the next visit from that
  computer.
- **An update has every deletion there ever was in its document,** as Yjs writes
  one, so a file that was edited in many thousands of places has large ones. One
  longer than 16 Mi characters of base64 is refused (`LONGEST_UPDATE` in
  `service.py`). The text is kept.
- **Somebody who may write to a file, and makes their own updates,** can use
  another person's client id ahead of them. What that person types next is then
  taken for something the document has, and is in their saves and not in the file.
  Nobody but a person who may delete the file's text anyway can do it.
- **JSON files:** what rules 14 and 15 list as not covered. And a file closed on
  every page has no editor on it, so nothing settles what two people did to it at
  once until somebody opens it.
- **One host, one backend.** Two hosts would each have a document of the same file.
  A second backend process is safe for what is stored, and a stream hears only of
  its own process's commits.

## The files

**The host** (`hocuspocus/src/`):

1. **[`documents.ts`](hocuspocus/src/documents.ts)** has the documents people have
   open: loaded, stored, tried again, edited from outside. Nothing here decides
   what a file says or who may type.
2. **[`backend.ts`](hocuspocus/src/backend.ts)** is all it asks of the backend, and
   [`token.ts`](hocuspocus/src/token.ts) who is let in.

**The backend** (`backend/wsfs/`):

3. **[`service.py`](backend/wsfs/service.py)** judges each request and stores what
   it did: a save (`_apply_save`), a write from outside (`_apply_write`), and what
   the host says of a document (`hold_document`). Nothing else in the backend
   changes a file.
4. **[`documents.py`](backend/wsfs/documents.py)** keeps each document's bytes and
   what waits for the host. It reads neither, and must not begin to: `pycrdt` is
   there for the tests alone.
5. **[`host.py`](backend/wsfs/host.py)** is all it asks of the host, and signs
   what lets a browser into a room.
6. **[`merge.py`](backend/wsfs/merge.py)** makes a writer's change in a text that
   has moved on (`merge`). It is the only place in the backend that compares
   texts to find out what somebody did. It touches no host and no database, and
   must stay that way. Don't ask it to be clever about what somebody meant: it
   never removes what was typed, and everything it is unsure of it keeps. Its
   tests make up thousands of edits.

**The browser** (`frontend/src/lib/`):

7. **[`writes.ts`](frontend/src/lib/wsfs/writes.ts)** is the pump: one write per
   file on its way, in the order they were made, tried until answered. It knows
   nothing of rooms or Yjs. Don't have it merge, or drop a save because a newer
   one has the same text: a snapshot may name either.
8. **[`room.svelte.ts`](frontend/src/lib/workspace/room.svelte.ts)** is the
   document of an open file: how it comes, how it follows the backend's while the
   host is away, and the host's room it joins.
   [`room-store.ts`](frontend/src/lib/workspace/room-store.ts)
   saves what is on screen, and
   [`rooms.ts`](frontend/src/lib/workspace/rooms.ts) knows which are open. None of
   them may work out what somebody else's write changed and type that into its own
   document. That is done once for everybody.
9. **[`rescue.ts`](frontend/src/lib/wsfs/rescue.ts)** is the last attempt as a
   page goes, and what the next page does with what was left. Don't use it on a
   page that is alive: it goes around the queue. Nothing in `rescue` may wait for
   anything.

Beside them, when you need it:
[`collaborator.ts`](frontend/src/lib/workspace/collaborator.ts), this computer's
copy.

The frontend's tests are at the end of each file, as types: `Expect<Invoke<typeof
f, [args]>, "=", result>` runs `f` and compares. What they call is in the
`*.harness.ts` beside it; what those of rooms live in is
[`world.harness.ts`](frontend/src/lib/workspace/world.harness.ts). Run one file's
with `npx vitest run src/lib/workspace/room.svelte.ts` in `frontend/`, one
backend test with
`./backend/cli/quicktest.sh backend/wsfs/__tests__/saves.py::<test>`, and the
host's with `npm test` in `hocuspocus/`.

## When somebody reports missing or doubled text

First find the file's id. The rows, the room and the browser's copy go by it.

```sql
SELECT entry_id, name, content_version FROM wsfs_heads WHERE workspace_id = '<id>';
```

**Ask the person:**

1. Which file, and what time, as exactly as they can say?
2. Is the text missing on the screen, or was it missing when the file was run,
   handed in or opened elsewhere? The first is about the document, the second about
   the file.
3. What did the toolbar say? "Synced" is said only when the server or the host has
   answered for everything on screen
   ([`saved.ts`](frontend/src/lib/workspace/saved.ts)). "Not saved yet" means that
   they hadn't, "Saved, not live" that the host was away, and "Not all in the
   file" that they may only read it, and see something that was never saved.
4. Was a second tab, a second computer or a second person in the file? Did the
   tutor or a program write it?
5. Is the tab, or that browser on that computer, still there? **If so, don't let
   them clear its data.** It may have the only copy. Have them open the file
   there again, with a network.

**Then look at the file's versions.** Saving never changes or removes one, so
most questions end here. The file's History shows them, with the reader's own
drafts and refused writes among them. It leaves out the saves that were kept
beside the file. For everybody's, and for those:

```sql
-- `timestamp` is when the server stored it; `made`, read from the id, is when
-- the browser made it, or the backend for one the host brought about.
-- `merges` names the write from outside that this version put together with what
-- others were typing.
SELECT id, position, user_id, timestamp, size, merges,
       to_timestamp(('x' || left(replace(id::text, '-', ''), 12))::bit(48)::bigint / 1000.0) AS made
  FROM wsfs_text_content
 WHERE entry_id = '<file>' ORDER BY position;
SELECT transaction, user_id, timestamp, size, reason, presented_version
  FROM wsfs_refused_text_content
 WHERE entry_id = '<file>' ORDER BY timestamp;
-- Its document, and what the host hasn't said it has.
SELECT name, revision, length(state) FROM wsfs_documents WHERE entry_id = '<file>';
SELECT id, name, user_id, created, length(update) FROM wsfs_document_updates
 WHERE entry_id = '<file>' ORDER BY id;
```

A `reason` of "somebody else had changed the file" is a save kept beside it, and
"the client had not shared this" is a draft. To read any of them, ask for it by its
transaction: `GET /wsfs/workspaces/<id>/entries/<file>/content?content=<transaction>`.

| What you find | What it means | Look at |
|---|---|---|
| A version has the missing text and a later one doesn't | Somebody or something took it out, and the later version's `user_id` and time say who. Restore the earlier version. | Who made the later one. A save takes out what its author's page deleted, or what somebody else's did before. |
| The same, in a whiteboard, notebook or other JSON file, and it is a whole item | Its author removed it, or a browser settling the text took it with something else that was removed. | Rules 14 and 15 |
| No version has it, a save kept beside does | Two people typed at once, and what both make never became a version. | Whether something waits in `wsfs_document_updates`: then the host hasn't come for it, or can't be reached. Its log says. |
| No version has it, a refused row does | A program's write came after another; or a save was refused, because its author may only read or the file was deleted. | The row's `reason` |
| Only a draft has it | The file was deleted, or bytes were written over it, or it got another document, as somebody typed. The person's History of the file has it. | `Room.standDown`, `Rooms.goOnIn` |
| Nothing on the server has it | It never left the browser | That browser's outbox and its copy of the document |
| Nothing is missing, and the letters of two lines are mixed | Two people typed at one spot and carried each other's carets along | `placesOf`, which keeps a caret by the letter on its left. One line cut in two by another is the case that is left ([COLLABORATION.md](COLLABORATION.md)): somebody pressed Enter at its end while it was being typed. |
| Nothing is missing, one line is in two or three pieces, and the pieces are far apart | A browser took a long stretch of the text out and put it back, while somebody typed in it. In the document, one client has a block of old lines as its first insertion. | Rule 13 |
| It is there twice, from one version to the next | If that version `merges` another, a program wrote the line that somebody was typing in: rule 8. If not, two sets of characters met: rule 4. | Whether the document's name is a version of this file, and what that version said |
| The version is right and the screen isn't | That browser hasn't heard of it, or has more that nobody saved | Open the file again: the first is put right as it opens, the second is saved. |

**Then the logs.** The backend's (`backend/backend_logs`, or
`./backend/cli/prod-compose.sh logs app`):

| The line says | It means |
|---|---|
| `the documents' host will come for this later: …` | A `pull` didn't reach the host. The host asks by itself within half a minute of being back. |
| `503 POST …: /documents/…` | A write from outside was turned away because the host didn't answer. The backend stored nothing of it. |
| `workspace …: a write is left for later: …` | The same, as a browser sent its outbox. It is in that browser still. |
| `entry …: what its document says can't be made a version: …` | The file's newest version can't be read back. Something in the database is damaged: look for what else is. |

The host's (`./backend/cli/prod-compose.sh logs hocuspocus`):

| The line says | It means |
|---|---|
| `backend: PUT …` | A store failed. It is tried again. |
| `…: update … can't be read, and is left out` | Bytes that are no Yjs update. The text saved with them is kept. |
| `…: the file has another document, or is no text any more` | Everybody in that room was put out, and goes on in the other document. |
| `…: NOT STORED before the end` | The host was stopped while the backend didn't answer. Browsers that have the file open bring it back. |

Caddy's log (`backend/caddy_logs`) has every request, and shares its
`X-Request-Id` with the backend's.

**Then the browser, if you have it.** Developer tools, Application:

- IndexedDB `document:<person>:<file>:<document>`: this computer's copy of the
  document, and the local storage of the same name but for the last part, which
  says which document it had last.
- IndexedDB `wsfs`: the outbox, for every workspace and person that used this
  browser.
- Local storage `wsfs:save:…`: what a closed page had not saved.
- The network tab: the websocket to `/collaboration`, one for all open files, and
  `POST …/documents/<file>` as a file is opened.

**To make it happen again,** use the browser scripts in
[e2e/README.md](e2e/README.md). `service-away.mjs` cuts the host, the backend
or both. `stalled-saves.mjs` drops saves. `storm.mjs` has several people type at
once, and with `RECORD=<file>` it writes down every update, which
`replay-history.mjs` replays to find the first bad one. In a script of your own,
cutting every connection makes the page reload, in development only: that tests
opening the app again, not staying through the cut.
[DRIVING-THE-APP.md](e2e/DRIVING-THE-APP.md) says how to keep the page.

## Traps

Each of these looks like a simplification, or a small improvement. Each would
lose or double text, or make a snapshot say what nobody saw.

**On the host**

- **Asking the backend for something while it answers `read` or `edit`.** The
  backend holds the workspace's lock, and what it would be asked waits for that.
- **Telling the backend `quiet` while somebody types.** Each store would be a
  version.
- **Forgetting an update once it is in the document.** It is let go of when a
  store that has it is taken.
- **Running a second one.**

**On the backend**

- **Storing the merged text as somebody's save,** since it says more. The save is
  what they saw, and a snapshot names it.
- **Reading a document here,** to save a call to the host. There would be two
  programs that merge, and they would have to agree about every byte.
- **Refusing a save that is out of date.** Its author did nothing wrong, and their
  characters are in the document already.
- **Making a version of the host's text while something waits.** It would take out
  what was just saved.
- **Keeping a document's name when a new one is made of the file,** or beginning
  one at any other version than the head. Whoever has the first would merge the
  two.
- **Diffing the document to a program's text** instead of merging by the three
  texts. Whatever was typed since the program read the file would be the
  difference, and be removed.
- **Running a second process.** A stream hears only of its own process's commits.
  `refuse_to_split_the_brain` stops `WEB_CONCURRENCY` above 1 at startup. It can't
  see uvicorn's `--workers`.

**In the browser**

- **Making a document from a text** in any way but `seedOf`, with the text of the
  version it is named after.
- **Saving a text made ready beforehand,** or waiting before the text is read. A
  save says what is on screen at the moment it is asked for.
- **Leaving out a save because its text was saved before,** or because the host
  has the characters. A snapshot may be about to name it.
- **Binding the editor before there is a document,** to show it sooner. The
  binding makes the editor say what the document says, which is nothing yet. The
  editor is on screen already, on the file's text, to be read.
- **Merging an outside write into the document here,** since the browser has
  both versions. Every browser would do it, each with its own characters.
- **Taking what somebody else typed for something the backend has,** while the host
  is away. It would be lost with a classmate's page that died.
- **Dropping a write from the outbox when it is answered.** It stays until the
  stream brings it, or the page would show the file without it for a moment. The
  write behind it is also stored as a difference from it. (What is kept beside, a
  draft and a refusal do go at once: no event follows them.)
- **Making the two orders in `writes.ts` the same.** `captureWrite` writes the
  row and then the bytes, so that a tab that dies leaves a sign that something is
  missing. `materialize` writes the bytes and then changes the row, so that a
  full disk leaves the row as readable as it was.
- **Sending the request before the note in `rescue`,** or awaiting anything
  there. The page may be gone at the next line.
- **Removing "only if it is still this room"** in `Rooms.close`, or `isClosing`.
  People close a tab and open the same file again while the first is still being
  written to disk.

## Before you change any of it

1. Find the rule above that your change touches, and run its test. Then break the
   code on purpose and see that test fail. If it doesn't, write one that does
   first.
2. Run `protocol.py`, `Rooms.BadAfternoons` and the host's afternoons for longer
   than usual, the whole backend suite, the host's tests, and the frontend's tests
   of `src/lib/wsfs` and `src/lib/workspace`.
3. If you changed how JSON files settle, run the tests of `src/lib/json` and
   `src/lib/editors`.
4. If you changed how a document begins, change both `seed.ts` files and both of
   their tests together.
5. Run `service-away.mjs`, `snapshot-on-screen.mjs` and `storm.mjs`. The tests
   have stand-ins for what is around them. These use the real ones.
6. If a rule changed, change this page in the same commit.
