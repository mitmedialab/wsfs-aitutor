# Syncing: how typed text is kept

This is for whoever changes the code that carries typing from an editor to the
database and to other people's screens. It takes about 20 minutes to read. It
assumes Python, TypeScript, and that you know what a
[Yjs](https://docs.yjs.dev) document is. It says how the code fits together,
what must stay true of it, and how to look into a report of lost or doubled
text.

It doesn't repeat what these say:

- [COLLABORATION.md](COLLABORATION.md): the services that hold rooms, and what
  happens [when one loses something](COLLABORATION.md#when-the-service-loses-something)
  or [is away](COLLABORATION.md#when-the-service-is-away).
- [tour/guide/02-saving.md](tour/guide/02-saving.md): the outbox, the server's
  one-write-at-a-time rule, and history, beside recordings of the app.

**The rule all of it serves: nobody loses what they typed.**

## The idea

**A file that people type in is a Yjs document, and the database has it.** A text
is only what the document says at one moment.

Yjs gives each character an identity (a client id and a number) as it is typed.
Merge two texts, and you have to guess what somebody meant. Merge two documents,
and there is nothing to guess: characters both have are there once, a deleted one
stays deleted, and it makes no difference in what order, how late or how often
anything arrives. So whoever has something somebody else lacks simply sends it.
This is done between two places:

- a browser sends the backend what was typed (a **save**);
- the backend sends every browser what each version changed, on the event stream,
  and all that a browser lacks when it asks, as it does when it opens the file.

**The collaboration service is besides.** It carries typing from one browser to
another at once, instead of some seconds later with a save. Nothing waits for it,
and nobody relies on what it holds: whoever joins a room brings it what it lacks,
under the same identities. So it may be away, or lose anything.

What can go wrong is a **second set of characters for one text.** Merge two
documents that were each made from the same text, and everything is there twice.
So a document is made from a text in one place only (`Documents.begin`), under a
name of its own, and characters of two documents never meet: whoever has some says
which document they are of. Whatever has only a text (a program, the tutor) goes
in as a *change*, in one place (`_merge_into`). An editor takes no typing before
its file's document is here.

## The words

- **File.** What the backend stores: an append-only list of versions in
  Postgres (`wsfs_text_content`).
- **Version.** What the file said at one moment. Its id is the **transaction**
  id, which the browser makes before it sends anything. So the same write can be
  sent twice and be stored once.
- **Document.** The file's Yjs document. Each version keeps the change that made
  it (`wsfs_text_content.update`), and every hundred of them are stored again as
  one **piece** (`wsfs_document_pieces`). A file that nobody ever opened has
  none. A file nearly always has one for good, and its **name**, a UUID, tells it
  from another that may be made of the file later.
- **Seed.** The first piece: the text of the version that the document began at.
- **Room.** The live copy of the document that the collaboration service holds
  (Y-Sweet or Liveblocks, or the backend's own memory under `none`), named for the
  file and the document (`name_room`). It only
  carries what people type to each other. In the browser, `Room` is the class
  that has one open file's document, whether or not the service can be reached.
- **Save.** What a browser sends of an open file: a Yjs update (`Save` in
  `contract.py`).
- **Write.** A whole text, for a file that is written from outside its document:
  by a program, the tutor, a restored version (`Write`).
- **State.** How much of a document somebody has: a Yjs state vector.
- **Outbox.** The browser's queue of writes and saves the server hasn't answered
  or the stream hasn't brought back yet, in IndexedDB.
- **Draft.** A text the server keeps beside the file, in its author's history.
  It never becomes what the file says.

## The path of one keystroke

```mermaid
flowchart LR
  E[Editor] <--> D[This browser's Y.Doc]
  D <-->|characters, at once| S[Collaboration service]
  S <--> D2[Other browsers]
  D -->|characters, after a pause| O[Outbox] --> B[Backend: the file's document] --> P[(Postgres)]
  B -->|what a version changed| D2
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
without anybody asking. Rules 11 and 12 say what it must leave.

### To a second person's screen

- The provider made by `Enter`
  ([`collaboration/ysweet.ts`](frontend/src/lib/workspace/collaboration/ysweet.ts)
  or its neighbors) sends the same update to the service, at once.
- The service sends it to everybody in the room. Their provider puts it in
  their document, and their `EditorBinding` in their editor.

No request to the backend is needed for this. Under `none` the backend is the
service, and both go through `/collaboration/rooms`.

### To Postgres

Meanwhile, in the browser that was typed in:

3. `UserEdits` in [`edits.ts`](frontend/src/lib/workspace/edits.ts) watches the
   same editor. It tells the person's own edits from everybody else's, and
   reports the first kind only.
4. `SharedTextFile.#watchEdits` in
   [`open-file.svelte.ts`](frontend/src/lib/workspace/open-file.svelte.ts) marks
   the file `dirty` and sets `typingDebouncer`: half a second after the last
   key, and at least every two seconds.
5. `SharedTextFile.store` asks `Room.send`, which asks `RoomStore.send` in
   [`room-store.ts`](frontend/src/lib/workspace/room-store.ts). It sends all that
   the document has beyond what the backend is known to have and what is on its
   way, whoever typed it (`#beyond`), with `Workspace.save`.
6. `save` in [`mutations.ts`](frontend/src/lib/wsfs/mutations.ts) mints the
   transaction and gives the save to `Pump.write` in
   [`writes.ts`](frontend/src/lib/wsfs/writes.ts), which puts it in the outbox and
   sends one per file at a time.
7. `POST /transactions` reaches `apply_within` in
   [`main.py`](backend/wsfs/main.py). `open_submission` locks the workspace's
   row. `_apply_save` in [`service.py`](backend/wsfs/service.py) adds the update
   to the file's document, and appends what that says now as a version, with the
   update beside it, in one transaction.
8. The answer has a digest of the file's text. A browser whose own text is
   another asks for the version ([`content.ts`](frontend/src/lib/wsfs/content.ts)).

### Everybody hears

9. The workspace's stream tells every browser that the file has a new version,
   with what it changed in the document (`StreamEvent.update`). `applyEvent` in
   [`workspace.ts`](frontend/src/lib/wsfs/workspace.ts) updates the browser's
   view, and takes the save out of the outbox if it was its own.
10. `Room.hear` in
    [`room.svelte.ts`](frontend/src/lib/workspace/room.svelte.ts) puts the
    change in the document. Most of the time the service brought it already, and
    nothing happens. The browser knows the file's new text by this, too, and
    needn't ask for it (`Workspace.know`). A change longer than 64 KB (`MOST_UPDATE` in
    [`stream.py`](backend/wsfs/stream.py)) isn't sent to everybody. The browsers
    that have the file open ask for it (`Room.catchUp`), as they do for every
    file whose version they don't know after their connection was away.

### A write from outside

A program, the tutor and *Restore* have a text, and the version they read it at.
`_apply_write` works out what they changed, and makes that change in the document
([`merge.py`](backend/wsfs/merge.py)), with what the room holds that nobody has
saved yet: that is the one time the backend reads a room, and it waits a second
for it at most (`read_rooms` in `main.py`). A classmate's last two seconds of
typing are nowhere else. Their text is a version as they wrote it. Where the document says
something else then, because somebody was typing, that is a second version
straight after, which `merges` the first.

## Where the truth is

The newest typing is always in a document in somebody's browser first. This is
who else has it, and how each state ends.

| State | Who has the newest text | What a save does | How it ends |
|---|---|---|---|
| **Not open yet.** The backend hasn't answered, and this computer has no copy. The editor shows the file's text and takes no typing. (A whiteboard or notebook says "Opening…".) | The file. | | The document comes. |
| **Live.** The ordinary state. | The room. The file is at most about two seconds behind. | Becomes the file. | |
| **Service away, backend here.** | This browser's document, and the file. Others see it when it is saved. | Becomes the file. | The provider reconnects by itself, and sends what is missing. |
| **Backend away, service here.** | The room. | Waits in the outbox, tried again after half a second, up to every 30. | The saves land, in any order. |
| **Both away.** | This browser: the document, IndexedDB and the outbox. | Waits in the outbox. | The same. If the tab was closed, the next visit opens the file on this computer's copy, connection or not, and sends the outbox, and what is in no save once the backend has answered (`RoomStore.begin`). |
| **Tab closed in the middle of sending.** | Whatever had it as the page went: see below. | Sent once more by `rescue`. | The next page to open the workspace on that computer finishes it. |
| **Room lost** by the service: older, empty, gone, or one it can't read or has no space for. | The file, and each browser that has it open. | Becomes the file, as ever. | Each browser that joins brings the room what it lacks. If nobody can join, the file goes on without. |
| **Backend set back** to a backup. | The browsers, for what was typed since. | Refused if it builds on what the backend lacks. | The browser asks what it has, and saves all beyond that (`RoomStore.begin`). |
| **Backend set back to before the file was made.** | The browsers that have it open. | Kept as a draft of the file that is made. | Each of those browsers makes the file again from its text, and one file comes of all that (rule 15). They go on in its document, as below. |
| **The file has another document.** The first one was damaged, or a backup from before it was put back. | The file. What this browser had, and the file doesn't say, is kept as a draft. | Refused, and kept as a draft. | The page goes on in the new one, and says that something is in the file's history (`Rooms.goOnIn`). |
| **No longer text.** The file was deleted, or bytes were written over it. | The file. What was on screen is kept as a draft (`Room.standDown`). | Kept as a draft. | Final. The person closes the file. |

**A tab that is closed.** `keepOnLeaving` in
[`leaving.ts`](frontend/src/lib/workspace/leaving.ts) hears two events. When the
page is hidden, it makes an ordinary save, because the page may come back. When
the page goes (`pagehide`), nothing that needs a later turn of the event loop
can be relied on, IndexedDB included. So `Room.rescue` puts whatever the server
has not answered for in `localStorage`, and sends the same in a request that
outlives the page (`rescue` in
[`rescue.ts`](frontend/src/lib/wsfs/rescue.ts)). The next visit sends the note
again, until it is answered (`recover`). One that builds on what the server lacks
is kept for two weeks, until the file is opened there.

**Opening a file.** `Room.open` goes in this order:

1. Read this computer's copy of the document (`persist`), which knows the
   document's name.
2. `POST /documents/{entry}`: the name of the file's document, and all of it.
   Asked until it is answered, and given up and asked again when the line goes
   quiet for half a minute. If that is another document, the copy is left alone,
   and this one is opened (rule 1). Two files don't wait for the answer and go on
   to 4: one whose copy says what the file does, and one that was made empty and
   is as it was made. The document of that one is named after the file, so the
   browser knows it.
3. `RoomStore.begin`: whatever this document has beyond the backend's is still to
   be saved. That is what an earlier page had not saved. Until then nobody knows
   that, and a file shut again sends nothing that is only from the copy.
4. Now it is `ready`, and an editor is bound to it.
5. `Room.#letIn` joins the service's room, for as long as the file is open. The
   provider connects when it can. What was in the room and in no save is saved
   by the next look (rule 9).

If the backend hasn't answered in a second and a half, a computer that has a copy
goes on to 4 with that. The rest comes when it comes.

## What must always hold

Each rule names the code that keeps it and a test that fails without that code.
A backend test is a function in `backend/wsfs/__tests__/`. A frontend test is a
type at the end of the file named, for example `Rooms.OpenWhatNobodySaved` in
`rooms.ts`.

**Two tests hold all of it.** Each spends afternoons at random with everything
going wrong, with every word typed numbered, and counts them in the end: in the
file, in its document, in the room and on every screen, once. `protocol.py` has
the real backend and a small model of a browser. `Rooms.BadAfternoons` has the
real browser code and a small model of the backend. `protocol.py` also breaks the
backend in five ways and checks that it notices (`test_it_notices`).
`PROTOCOL_SEEDS=0-400` and `AFTERNOONS=200` make them go on for longer.

### The document

1. **A document has a name, and characters of two documents never meet.** The
   same text in two documents is two sets of characters, and merged it is there
   twice. A file is given a document the first time it is opened, under the
   workspace's lock. It is given another only if the first can't be used: its
   pieces were damaged, or the database went back to before it had one
   (`Documents.take` and `Documents.begin`). Each has a random name, stored with
   every piece and every version's update. That name is part of the room's
   (`name_room`) and of the browser's copy's (`copyName` in `collaborator.ts`),
   and is said in every save, in the answer to whoever opens the file, and in what
   the stream says of a version. **The backend refuses a save of another document**
   (`Refusal.OTHER_DOCUMENT`, in `_take_in`). That check alone keeps the file from
   ever saying its text twice, whatever a browser does. A browser that learns of
   another document merges nothing: it leaves its own, goes on in the new one, and
   keeps what it had and the file doesn't in the author's history
   (`Rooms.goOnIn`). One document has a name that isn't random: of a file that was
   made empty and is as it was made, the file's own id. Nobody had typed in it, so
   there are no other characters for these to meet.
   *Tests:* `test_a_document_made_again_is_another_and_nobody_s_copy_of_the_first_is_merged_with_it`,
   `test_a_save_of_another_document_is_refused_and_no_part_of_it_kept`,
   `test_what_an_older_app_left_in_a_room_is_not_the_document_s` and
   `test_a_file_made_empty_has_a_document_its_maker_can_name` (`documents.py`),
   `test_a_document_made_again_and_again_says_nothing_twice` (`protocol.py`),
   `test_everybody_who_opens_the_file_at_once_finds_it_there_once`
   (`lost_rooms.py`), `Room.AnotherDocument` and `Room.AnotherDocumentForAll`
   (`room.svelte.ts`), `persist.AnotherDocument` (`collaborator.ts`).
2. **The document and the file say the same.** The version and its update are
   stored in one transaction. A document in memory belongs to the unit of work
   that took it, and only its commit gives it back (`Submission.commit`): after
   anything else it may hold what the database doesn't. If they ever differ,
   something was damaged: the text wins, the file gets another document made of
   it, and it is logged (`Documents.take`).
   *Tests:* `test_it_notices` (`protocol.py`),
   `test_a_document_made_again_is_another_and_nobody_s_copy_of_the_first_is_merged_with_it`
   (`documents.py`).
3. **An update is read before anything is given it, and taken whole or not at
   all.** Anybody who may type can send any bytes. Half a letter in a string
   ends the backend's process, and a picture or a list in the text, which its
   string doesn't show, has every later edit land beside its place. So
   `read_update` in [`updates.py`](backend/wsfs/updates.py) reads it first. It
   takes whatever isn't typing as deleted already. It can't refuse it: the
   services take anything, and what is in a room once is in every save that
   anybody there makes. The pages delete it too, when they hear of the save.
   Letters that were sent one by one are joined, of which some tens of thousands
   in one update would take the backend's memory. What is no update at all is
   refused. One that builds on characters the document lacks, which Yjs would set
   aside and say nothing, is refused too (`Document.take_in`, `Incomplete`). The
   browser then asks what the document has (`Room.catchUp`), and saves all that its
   own has beyond that.
   *Tests:* `updates.py`, `test_what_is_no_update_is_refused_and_changes_nothing`,
   `test_something_else_in_the_room_stops_nobody_s_typing`
   and `test_a_save_with_a_gap_is_asked_for_the_rest_and_nothing_of_it_is_kept`
   (`saves.py`), `Room.AfterTheServerWentBack` (`room.svelte.ts`),
   `RoomStore.SomethingElseInTheRoom` (`room-store.ts`).
   *Not covered:* somebody who may write to a file and makes their own updates
   can use another person's client id ahead of them. What that person types next
   is then acknowledged and not kept. A save can't be held to its sender's ids,
   because it rightly has what classmates typed in it too. Nobody but a person who
   may delete the file's text anyway can do it.
4. **A write from outside takes out nothing that its writer hadn't read.** It is
   made in the document as the change from the text it was made from (rule 14).
   `merge` works by whole lines. A line the writer took out goes, unless somebody
   typed in it since: then it stays, whole, beside what the writer put there. Two
   people's changes to one line are both made in it only when they touch different
   words (`_merge_line`). Compared letter by letter, `assert` typed over `pass`
   holds the old word's `ass`, and lost it when the tutor replaced that line.
   What the room holds already isn't put in again, even half typed.
   *Tests:* `test_nothing_anybody_typed_is_ever_lost`,
   `test_two_people_who_write_over_the_same_lines_have_each_line_whole` and
   `test_a_line_spelled_across_two_of_the_document_s_is_still_carried` (`merge.py`),
   `test_what_the_writer_wrote_and_what_others_typed_are_two_versions`
   (`outside_writes.py`).
   *Not covered:* a line that somebody is typing in as a program writes the same
   line may be there twice, once as each has it. And the backend waits a second
   for the service to say what the room holds (`SOON` in `main.py`). After that
   the writer's change is merged without it, and the line that somebody was just
   typing in may be cut.
5. **Lines end with `\n` in a document,** whatever they end with in the file, since
   Monaco ends all lines of a model alike, and with one `\r` in the text everything
   typed below it would go in a character too early. Whatever is put into a
   document has `\n` first (`become` in `room-text.ts`; `build_seed`, `_merge_into`
   and `make_storable` in the backend), and a file with `\r\n` keeps it until
   somebody writes it.
   *Tests:* `become.LineEnds` (`room-text.ts`), `EditorBinding.KeepsLineFeeds`
   (`editors/code/binding.ts`), `Room.FromWindows` (`room.svelte.ts`),
   `openFilesOverride.RowsFromAProgram` (`override.ts`),
   `test_a_document_has_line_feeds_whatever_is_put_into_it` (`documents.py`),
   `test_a_program_s_line_ends_stay_out_of_the_document` and
   `test_a_file_from_windows_has_line_feeds_once_it_is_written`
   (`outside_writes.py`).

### Rooms

6. **No room is trusted, and none is waited for.** A room may be behind the file,
   ahead of it, empty or gone, and that is no error. The backend gives browsers the
   document itself, and writes in no room; it reads one only to spare what somebody
   is typing (rule 4). An error from the service is an error there, never an
   empty room.
   *Tests:* `test_whoever_opens_the_file_has_all_of_it_and_brings_it_to_the_room`,
   `test_whoever_may_only_read_has_all_of_the_file_alone_in_a_room_that_went_back`
   and `test_a_file_is_opened_typed_in_and_read_by_others_with_no_service`
   (`lost_rooms.py`), `test_a_room_that_can_t_be_read_goes_on_in_a_new_one`
   (`unreadable_rooms.py`),
   `test_a_room_that_could_not_be_read_raises_rather_than_reading_as_empty`
   (`collaboration.py`), `Room.NoService` and `Room.ReaderAlone`
   (`room.svelte.ts`), `Rooms.OpenWhatNobodySaved` (`rooms.ts`).
7. **Everybody who has a file open has every version of it,** in the room or not. Each
   comes on the stream with its update, or is asked for (`Room.hear`,
   `Room.catchUp`), and both again after a connection was away. An update that
   comes before the document it belongs to is kept by Yjs until that does.
   *Tests:* `test_it_notices` (`protocol.py`),
   `test_a_write_reaches_everybody_who_has_the_file_open` and
   `test_a_long_write_is_asked_for_by_those_who_have_the_file_open`
   (`outside_writes.py`), `connect.openDocument.Told` (`workspace.ts`), `Room.NoService`,
   `Room.CatchUpAfterOwnWrite` and `Room.HeardAfterAnOutage` (`room.svelte.ts`).
8. **Nobody types in a file before its document is here:** the backend's, or this
   computer's copy, or an empty one for a file that was made empty and is as it was
   made (`Rooms.documentOf`). `Room.ready`, and `SharedTextFile.#show`, which lets the editor be typed in.
   *Tests:* `SharedTextFile.TypedInOnceItsDocumentIsHere` (`open-file.svelte.ts`),
   `Rooms.OpenedThroughAnOutage` (`rooms.ts`), `Room.ThisMachinesCopy` and
   `Room.OpensAtOnce` (`room.svelte.ts`).

### The browser

9. **Whatever the document has and the backend hasn't is unsaved, and gets
   saved.** `RoomStore` keeps a second document beside the room's: what the
   backend is known to have, which is what it answered when it was asked and what
   the stream said of each version since. What the room's document has beyond
   that is unsaved, whoever typed it, and nothing else decides it. It is worked out
   each time, so a save that is refused, or that nobody knows the fate of, has
   nothing to put back. While a save is on its way, what it had isn't sent again
   (`RoomStore.#sent`), and if nobody tells of it, the backend is asked. If the
   backend turns out to lack what it was known to have, it was set back: it is
   asked for everything (`RoomStore.forgetsAfter`). Whoever made an edit saves it,
   and that alone can leave the file short: a page may die with its typing in the
   room and in no save. So whoever has the room open looks once all is still, and
   saves what is unsaved (`RoomStore.look`). What can't be saved, because the
   server refuses it or everybody there may only read, is asked about less and
   less often, down to some twice a minute. A page of somebody who may only read
   says "Not all in the file" then.
   *Tests:* `RoomStore.Unsaved` and `RoomStore.AskedWithNoEnd`
   (`room-store.ts`), `describe.NotInTheFile` (`saved.ts`), `Room.LeftInTheMiddle`,
   `Room.ShutAgainAtOnce`, `Room.ManyType`, `Room.AnotherPagesTyping`, `Room.TypedWithNoService`, `Room.NoService` and
   `Room.HeardAfterAnOutage` (`room.svelte.ts`),
   `Rooms.ClosedWithSomethingUnsaved`, `Rooms.OpenWhatNobodySaved` and
   `Rooms.OpenAfterTypingOffline` (`rooms.ts`).
   *Not covered:* an update has every deletion there ever was in its document, as
   Yjs writes one. A save made in a file that was edited in some fourteen thousand
   separate places is too long for a request that outlives its page (rule 21). It
   is then sent the ordinary way, and otherwise by the next visit from that
   computer.
   A file closed on every page has no editor on it, so nothing
   settles what two people did to a JSON file at once. A whiteboard can say
   something no program can read until somebody opens it, which puts it right
   with nothing lost.
10. **Only what differs is written into a document,** however much text lies
    between two changes: a program's write into an open file (`become` in
    `room-text.ts`, `deltaBetween` in `delta.ts`), and on the backend rule 4.
    Whatever is taken out and put back cuts the line of somebody who is typing
    there. An emoji is changed whole, never half of it, which would be stored as
    `�` (`commonEnds` in `common-ends.ts`).
    *Tests:* `deltaBetween.FarApart` (`delta.ts`), `commonEnds.InASharedText`
    (`common-ends.ts`), `become.LineEnds` (`room-text.ts`).

11. **Settling a JSON file never takes a whole item that nobody removed.** What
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
    A test's items must be written as the editor writes them. The whiteboard's
    once had their `id` first, which real shapes don't, and the rule passed its
    tests and did nothing on a real board.
    *Not covered:* the tree view of a plain JSON file, which has nothing to say
    what an item is, can lose one when several people change a list at once.
    The notebook has the rule too, but its tests pass without it.

12. **What people write one after another is never settled away, whether that is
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

13. **An editor says what its shared text says, after every change to either.**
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

14. **A write is judged by what it was made from.** It names the version its
    writer read, and is refused unless the file is still at it, or at the version
    that merged it (`_cas` and `_is_the_same_write` in `service.py`). Made on top of
    a save of this browser's own that has no answer yet, it also says what text it
    was made from (`made_from`): that save may turn out to have made the file say
    more than its writer knew. A save is never out of date.
    *Tests:* `test_two_processes_cannot_both_win_one_version` (`two_writers.py`),
    `test_a_write_made_from_less_than_the_save_it_follows_takes_nothing_out`
    (`saves.py`).
15. **Each is applied once, however often it is sent.** `adjudicate` in
    `service.py` looks for its transaction first.
    *Test:* `test_a_save_sent_again_is_done_once` (`saves.py`).
    **Everybody hears of it, though its author got no answer.** A commit can land
    and its answer be lost. When the write is sent again, the streams are given
    the workspace's last change (`_tell_again` in `main.py`), and a stream that
    is behind it reads what it missed from the logs (`follow`).
    *Test:* `test_a_write_whose_commit_got_no_answer_is_told_to_everybody`
    (`saves.py`).
    So is a file that the backend lost, because a backup from before it was made
    was put back. Everybody who has it open makes it again
    (`createLostAgain` in `workspace.ts`), under the file's own id. So the first of
    a class makes the file, and the others are refused, and go on in that one. Who
    had something else on screen has that in their history then (rule 1). A file
    that nobody has open is not made again.
    *Tests:* `test_a_file_that_everybody_makes_again_is_made_once` (`saves.py`),
    `Rooms.LostFile` (`rooms.ts`).
16. **What is refused is kept,** in its author's history, as text. `decline` in
    `service.py`. A save with a gap, one of another document than the file has,
    and one that is no update can't be read by the server, so the browser sends
    its text (`isUnread` in `contract.ts`, `keepTextOf` in `mutations.ts`). For a
    file that the backend lost, it does so once the file is made again (rule 15).
    *Tests:* `test_kept_texts_read_back_as_sent_whenever_their_create_lands`
    (`refused.py`),
    `test_a_save_of_a_file_deleted_meanwhile_is_kept_in_its_author_s_history`
    (`saves.py`).
17. **One per file is on its way at a time, in the order they were made.**
    `drain` and `materialize` in `writes.ts`. The first waits for its file's
    creation. A write follows what its text was made from (`Made` in `outbox.ts`),
    written down the moment it is made, and nothing newer.
    For that to be true, whoever reads the file is shown the newest save made
    here from the moment it is made (`asShown` in `workspace.ts`).
    *Tests:* `pump.ChainOfTwo`, `pump.WaitsForCreate`, `pump.AcrossTheirs`
    (`writes.ts`), `connect.reconnect.TypedWhileAClassmateStored`,
    `connect.ownSaves.Reopened`, `connect.ownSaves.CutBetween` and
    `connect.ownSaves.BadAfternoons` (`workspace.ts`).
18. **What got no answer is sent again until it gets one.** `retryLater`
    in `writes.ts`. When the connection returns, the queue is presented in as
    many requests as it needs (`presentQueue` in `outbox.ts`): one that is too
    large is refused every time, and the workspace would never open again.
    *Tests:* `toPayload.RetryAlone` (`writes.ts`),
    `connect.ownSaves.MoreThanOneRequestCarries` (`workspace.ts`).
19. **Whatever is in the queue can be read again.** A write is stored as a
    difference only behind one that this page queued. One whose bytes couldn't be
    stored is taken out. One that is about to lose the write in front of it is
    stored whole first. A tab that takes a write out keeps the bytes that another
    tab's is a difference from (`amendOtherTabs` in `indexed.ts`).
    *Tests:* `pump.AdoptedTailIsNotChained`, `pump.StoreRefuses` and
    `pump.DiskFullOnTheWayOut` (`writes.ts`), `bytesWhileStoring.BehindAnotherTabs`
    (`indexed.ts`).
20. **`Rooms` knows the room an editor is bound to,** and never one that is being
    put down. Nobody would tell it of versions otherwise. When a file gets another
    document, its editors go to the new room at the same moment (`Room.next`).
    *Tests:* `Rooms.ReopenWhileClosing` (`rooms.ts`), `Room.AnotherDocument`
    (`room.svelte.ts`).

### The page goes

21. **What was typed is on this computer before a request is made for it.** The
    note, in `rescue`.
    *Tests:* `connect.rescue.Again` (`rescue.ts`), `Room.AsThePageGoes` (`room.svelte.ts`).
22. **What waits in a browser is for the person who typed it.** In a lab, one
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

## The files

1. **[`documents.py`](backend/wsfs/documents.py)** is the file's document: made,
   stored in pieces, read back, edited, and kept in memory while it is in use. It
   judges nothing, and knows of no service.
2. **[`updates.py`](backend/wsfs/updates.py)** reads what a browser or a service
   sent, before anything is given it, and takes what isn't typing as deleted
   (rule 3). Whatever else gives bytes to pycrdt goes through it.
3. **[`service.py`](backend/wsfs/service.py)** judges each request and stores what
   it did: a save (`_apply_save`), a write from outside (`_apply_write`), and
   the version, its update and the answer in one transaction. It uses the other
   three, and nothing else in the backend changes a file.
4. **[`merge.py`](backend/wsfs/merge.py)** makes a writer's change in a text that
   has moved on (`merge`). It is the only place in the backend that compares
   texts. It touches no service and no database, and must stay that way. Don't ask
   it to be clever about what somebody meant: it never removes what was typed, and
   everything it is unsure of it keeps. Its tests make up thousands of edits.
5. **[`writes.ts`](frontend/src/lib/wsfs/writes.ts)** is the pump: one write per
   file on its way, in the order they were made, tried until answered. It knows
   nothing of rooms or Yjs. Don't have it merge, or drop a write because a newer
   one has the same text.
6. **[`room.svelte.ts`](frontend/src/lib/workspace/room.svelte.ts)** is the
   document of an open file: how it comes, how it follows the backend's, and the
   service it joins. [`room-store.ts`](frontend/src/lib/workspace/room-store.ts)
   saves what is typed in it, and
   [`rooms.ts`](frontend/src/lib/workspace/rooms.ts) knows which are open. None of
   them may work out what somebody
   else's write changed and type that into its own document. That is the backend's
   work, and it is done once for everybody.
7. **[`rescue.ts`](frontend/src/lib/wsfs/rescue.ts)** is the last attempt as a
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
with `npx vitest run src/lib/workspace/room.svelte.ts` in `frontend/`, and one
backend test with
`./backend/cli/quicktest.sh backend/wsfs/__tests__/saves.py::<test>`.

## When somebody reports missing or doubled text

First find the file's id. The rows, the room and the browser's copy go by it.

```sql
SELECT entry_id, name, content_version FROM wsfs_heads WHERE workspace_id = '<id>';
```

**Ask the person:**

1. Which file, and what time, as exactly as they can say?
2. Is the text missing on the screen, or was it missing when the file was run,
   handed in or opened elsewhere? The first is about the room, the second about
   the file.
3. What did the toolbar say? "Synced" is said only when the server has answered
   for everything on screen ([`saved.ts`](frontend/src/lib/workspace/saved.ts)).
   "Not saved yet" means that it hadn't, and "Not all in the file" that they
   may only read it, and see something that was never saved.
4. Was a second tab, a second computer or a second person in the file? Did the
   tutor or a program write it?
5. Is the tab, or that browser on that computer, still there? **If so, don't let
   them clear its data.** It may have the only copy. Have them open the file
   there again, with a network.

**Then look at the file's versions.** Saving never changes or removes one, so
most questions end here. The file's History shows them, with the reader's own drafts
and refused writes among them. For everybody's:

```sql
-- `timestamp` is when the server stored it; `typed`, read from the id, is when
-- the browser made it. `merges` names the write from outside that this version
-- put together with what others were typing.
SELECT id, position, user_id, timestamp, size, length(update) AS changed, document, merges,
       to_timestamp(('x' || left(replace(id::text, '-', ''), 12))::bit(48)::bigint / 1000.0) AS typed
  FROM wsfs_text_content
 WHERE entry_id = '<file>' ORDER BY position;
SELECT transaction, user_id, timestamp, reason FROM wsfs_refused_text_content
 WHERE entry_id = '<file>' ORDER BY timestamp;
```

A `reason` of "the client had not shared this" is a draft.

| What you find | What it means | Look at |
|---|---|---|
| A version has the missing text and a later one doesn't | Somebody or something took it out, and the later version's `user_id` and time say who. Restore the earlier version. | Who made the later one. A save takes out only what its author's page deleted, or what somebody else's did and had not saved yet. |
| The same, in a whiteboard, notebook or other JSON file, and it is a whole item | Its author removed it, or a browser settling the text took it with something else that was removed. | Rules 11 and 12 |
| No version has it, a refused row does | A program's write came after another; or a save was refused, because its author may only read or the file was deleted. | The row's `reason` |
| Only a draft has it | The file was deleted, or bytes were written over it, or it got another document, as somebody typed. The person's History of the file has it. | `Room.standDown`, `Rooms.goOnIn` |
| Nothing on the server has it | It never left the browser | That browser's outbox and its copy of the document |
| Nothing is missing, and the letters of two lines are mixed | Two people typed at one spot and carried each other's carets along | `placesOf`, which keeps a caret by the letter on its left. One line cut in two by another is the case that is left ([COLLABORATION.md](COLLABORATION.md)): somebody pressed Enter at its end while it was being typed. |
| Nothing is missing, one line is in two or three pieces, and the pieces are far apart | A browser took a long stretch of the text out and put it back, while somebody typed in it. In the room, one client has a block of old lines as its first insertion. | Rule 10 |
| It is there twice, from one version to the next | If that version `merges` another, a program wrote the line that somebody was typing in: rule 4. If not, two sets of characters met: rule 1. | Whether `document` is another from there on |
| The version is right and the screen isn't | That browser hasn't heard of it, or has more that nobody saved | Open the file again: the first is put right as it opens, the second is saved. Then rule 7 |

**Then the backend's log** (`backend/backend_logs`, or
`./backend/cli/prod-compose.sh logs app`):

| The line says | It means |
|---|---|
| `entry …: its document did not say what the file does; made again from its text` | One of the two was damaged in the database. Look for what else was. The file has another document now. |
| `entry …: its document can't be read back whole` | The same. |
| `room …: not read before a write from outside` | The service was away or slow. The write is in the file. What was being typed joins it with the next save. |

Caddy's log (`backend/caddy_logs`) has every request, and shares its
`X-Request-Id` with the backend's.

**Then the browser, if you have it.** Developer tools, Application:

- IndexedDB `document:<person>:<file>:<document>`: this computer's copy of the
  document, and the local storage of the same name but for the last part, which
  says which document it had last.
- IndexedDB `wsfs`: the outbox, for every workspace and person that used this
  browser.
- Local storage `wsfs:save:…`: what a closed page had not saved.
- The network tab: `POST …/documents/<file>` as the file is opened. Until it is
  answered, there is no document, unless this computer has a copy.

**To make it happen again,** use the browser scripts in
[e2e/README.md](e2e/README.md). `service-away.mjs` cuts the service, the backend
or both. `stalled-saves.mjs` drops saves. `storm.mjs` has several people type at
once, and with `RECORD=<file>` it writes down every update, which
`replay-history.mjs` replays to find the first bad one. In a script of your own,
cutting every connection makes the page reload, in development only: that tests
opening the app again, not staying through the cut.
[DRIVING-THE-APP.md](e2e/DRIVING-THE-APP.md) says how to keep the page.

## Traps

Each of these looks like a simplification, or a small improvement. Each would
lose or double text.

**On the backend**

- **Writing in rooms from here,** so that they are right before anybody joins.
  Whoever joins brings the document, and a backend that writes in rooms has to
  know what is in each, wait for a service, and go on when it can't.
- **Making a document from a text** anywhere but in `Documents.begin`, or keeping
  the name of a document that was made again. Whoever has the first would merge
  the two.
- **Typing in a document with pycrdt's own client id.** It has 53 bits, and
  Y-Sweet reads 32 of them: the characters come back as others, and are there
  twice (`open_document`).
- **Applying an update and not asking whether all of it went in.** Yjs sets aside
  what builds on characters that are missing, and it isn't in what you then encode.
- **Keeping the document in memory after a unit of work failed,** to save reading
  it again. It holds what was never stored, and the next save would build on that.
- **Diffing the document to a program's text** instead of merging by the three
  texts. Whatever was typed since the program read the file would be the
  difference, and be removed.
- **Reading an error from the service as an empty room.**
- **Running a second process.** A stream hears only of its own process's commits. `refuse_to_split_the_brain`
  stops `WEB_CONCURRENCY` above 1 at startup. It can't see uvicorn's `--workers`.

**In the browser**

- **Binding the editor before there is a document,** to show it sooner. The
  binding makes the editor say what the document says, which is nothing yet. The
  editor is on screen already, on the file's text, to be read.
- **Taking typing before there is a document,** as a text to be merged in later.
  It takes a merge by text here as well, somewhere to keep that text if the page
  dies, and a way not to put it in twice.
- **Merging an outside write into the document here,** since the browser has
  both versions. Every browser would do it, each with its own characters.
- **Taking what the backend sent for something to save,** or what a room sent for
  something the backend has. The first sends the whole file back with the next
  save, and the second loses what a classmate's page died with.
- **Saving only what the person here typed.** What they typed may stand on what
  somebody else did and has not saved: the save would have a gap (rule 3).
- **Dropping a write from the outbox when it is answered.** It stays until the
  stream brings it, or the page would show the file without it for a moment. The
  write behind it is also stored as a difference from it. (A draft and a refusal
  do go at once: no event follows them.)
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
2. Run `protocol.py` and `Rooms.BadAfternoons` for longer than usual, the whole
   backend suite, and the frontend's tests of `src/lib/wsfs` and
   `src/lib/workspace`.
3. If you changed how JSON files settle, run the tests of `src/lib/json` and
   `src/lib/editors`.
4. Run `service-away.mjs` with `COLLABORATION=y-sweet`, and `storm.mjs`. The tests
   have stand-ins for the service and the browser. These use real ones.
5. If a rule changed, change this page in the same commit.
