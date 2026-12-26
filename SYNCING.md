# Syncing: how typed text is kept

This is for whoever changes the code that carries typing from an editor to the
database and to other people's screens. It takes about 25 minutes to read. It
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

**The rule all of it serves: nobody loses what they typed.** Where the code
can't tell, it keeps too much. Text that is there twice can be seen and
deleted. Text that is gone can't.

## The words

- **File.** What the backend stores: an append-only list of versions in
  Postgres (`wsfs_text_content`). It is the durable truth.
- **Version.** One stored write. Its id is the **transaction** id, which the
  browser makes before it sends anything. So the same write can be sent twice
  and be stored once.
- **Room.** The shared Yjs document of one open file, named by the file's id.
  It is held by the collaboration service (Y-Sweet or Liveblocks, or the
  backend's own database under `none`).
- **Standing**, or **base.** The version that a room's text descends from. The
  backend remembers it (`wsfs_rooms.base`). Null means that nobody has filled
  the room.
- **Seed.** What the backend puts in an empty room: the file's text.
- **Carry.** The backend takes a write that came from outside the room (the
  tutor's, a program's, a restored version) and merges it into the room.
- **Copy.** The backend's own copy of a room's document (`wsfs_room_copies`).
- **Outbox.** The browser's queue of writes the server hasn't answered or the
  stream hasn't brought back yet, in IndexedDB.
- **Hand over.** The browser gives its Yjs update to the backend, which puts it
  in the room, or in the copy if the service is away.
- **Draft.** A write the server keeps beside the file, in its author's history.
  It never becomes the file's text.

The idea to hold on to: **a file is text and a room is characters.** Two texts
that say the same are the same text. Two rooms that say the same may hold
different characters, since Yjs gives each character an identity (a client id
and a number) when it is inserted. Merge those two rooms, and everything is
there twice. Most of the care in this code is about never making a second set
of characters for text that somebody already has.

## The path of one keystroke

Every text file is on two paths at once. One takes characters through the room
to other screens. The other takes the whole text to the database.

```mermaid
flowchart LR
  E[Editor] <--> D[This browser's Y.Doc]
  D <-->|characters, at once| S[Collaboration service]
  S <--> D2[Other browsers]
  D -->|text, after a pause| O[Outbox] --> B[Backend] --> P[(Postgres)]
  B -->|a new version landed| D2
  B <-->|seeds, carries, copies| S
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
without anybody asking. Rules 18 and 30 say what it must leave.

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
   [`room-store.ts`](frontend/src/lib/workspace/room-store.ts). It sends the
   whole text with `Workspace.writeShared`, marked `inRoom`: *the room holds
   this already*.
6. `writeEntry` in [`mutations.ts`](frontend/src/lib/wsfs/mutations.ts) mints
   the transaction and gives the write to `Pump.write` in
   [`writes.ts`](frontend/src/lib/wsfs/writes.ts).
7. `captureWrite` puts it in the outbox. `drain` sends one write per file at a
   time, and `materialize` decides which version it says it follows: the write
   in front of it, or the last version the stream confirmed, unless somebody
   else wrote since it was made (rule 22).
8. `POST /transactions` reaches `apply_within` in
   [`main.py`](backend/wsfs/main.py). `open_submission` locks the workspace's
   row. `adjudicate` in [`service.py`](backend/wsfs/service.py) answers a write
   it has seen before without applying it again, and refuses one that follows
   any version but the current one (`_cas`).
9. `_commit` in `main.py` stores the version and moves the room's standing to
   it, in one transaction. `Keeper.stand_at` in
   [`keeper.py`](backend/wsfs/keeper.py) then remembers it, and asks for a copy
   of the room once its people pause (`_copy_later`).

### Everybody hears

10. The workspace's stream tells every browser that the file has a new version.
    `applyEvent` in [`workspace.ts`](frontend/src/lib/wsfs/workspace.ts) updates
    the browser's view, and takes the write out of the outbox if it was its own.
11. `Rooms.#tell` in [`rooms.ts`](frontend/src/lib/workspace/rooms.ts) passes it
    to `Room.hear`, which asks the backend to settle the room:
    `POST /rooms/{entry}`, `ensure_room` in `main.py`. After a write that a
    member of the room made, this costs one small query and a look at memory.
    After a write from outside, this is what carries it into the room
    (`Keeper.ensure`), if nobody asked first.

So the service gets each keystroke, and the database gets the whole text at each
short pause. One question keeps the two in step: does the room stand at the
file's version?

## Where the truth is

The newest typing is always in a document in somebody's browser first. This is
who else has it, and how each state ends.

| State | Who has the newest text | What a save does | How it ends |
|---|---|---|---|
| **Room not open yet.** A text editor shows the file's text and is bound to nothing. (A whiteboard or notebook says "Opening…", and nobody can type in it.) | The editor. `EarlyTyping` keeps it as a note on this computer and as a draft on the server. | Kept as a draft. | The room opens, and `carryIn` puts the typing in it once. |
| **Room live.** The ordinary state. | The room. The file is at most about two seconds behind. | Becomes the file. | |
| **Service away, backend here.** | This browser's document, and the file. Other browsers don't see it as it is typed. | Becomes the file. The document is handed over beside it (`#carryThroughHost`), and the backend merges it into its copy (`Keeper._keep_for_later`). Once the file has a write from outside, which nobody can carry into the room meanwhile, the room is out of touch: see that row. | The provider reconnects by itself and sends what is missing. Whoever opens the file first is given the copy (`Keeper.check`). |
| **Backend away, service here.** | The room. | Waits in the outbox, tried again after half a second, up to every 30. | The first save to arrive becomes the file. Others may be refused, and their tabs store again if the file lacks anything (`#retryAfterRefusal`). |
| **Both away.** | This browser: the document, IndexedDB and the outbox. | Waits in the outbox. | The hand-over and the save are both tried until they land. If the tab was closed, the next visit hands over the document first (`handOverUnsent`), sends the saves after, and then stores what others wrote meanwhile (`storeWhatRoomsHold`). |
| **Tab closed in the middle of sending.** | Whatever had it as the page went: see below. | Sent once more by `rescue`. | The next page to open the workspace on that computer finishes it. |
| **Room lost** by the service: older, empty or gone. | The backend's copy and the file. | As with a live room. | `Keeper.check`, before anybody joins and when a copy is due, puts back what is missing. |
| **Out of touch.** The room is joined, but this browser hasn't heard everything (`#behind`). | The room, and this browser for what it typed. | Kept as a draft, and handed over. | The room asks again, less often each time (`RoomStore.askAgainLater`), and at the next change to the file. If the file is closed first, `Rooms.close` has its room opened again once there is a connection. If the page is closed, the next visit does that, as when both were away. |
| **No longer text.** The file was deleted, or bytes were written over it. | The file. What was on screen is kept as a draft (`Room.standDown`). | Kept as a draft. | Final. The person closes the file. |

Two of these need more words.

**A tab that is closed.** `keepOnLeaving` in
[`leaving.ts`](frontend/src/lib/workspace/leaving.ts) hears two events. When the
page is hidden, it makes an ordinary save, because the page may come back. When
the page goes (`pagehide`), nothing that needs a later turn of the event loop
can be relied on, IndexedDB included. So `Room.storeAsThePageGoes` does three
things that don't need one:

1. What the service hasn't confirmed goes into `localStorage`, as a Yjs update.
2. The same update is handed over, in a request that outlives the page.
3. The file's text is written, in another such request (`rescue` in
   [`rescue.ts`](frontend/src/lib/wsfs/rescue.ts)). If a write with that text is
   already on its way, that same transaction is sent again.

A room that is out of touch does the first only: its text may be older than the
file.

If the room never opened there is no document, so `EarlyTyping.rescue` leaves a
note of the text in `localStorage` and then sends the write. On the next visit
`recover` reads the notes, and asks the server about any it isn't sure of.

**Opening a file** is when the most can go wrong, because an old document can
meet a new file. `Rooms.open` goes in this order, and each step waits for the
one before:

1. `recall`: read this computer's copy of the document.
2. `handOverWhatWasKept`: give it to the backend.
3. `host.open`, which is `Keeper.check`: the backend reads the room, and puts
   back or carries in what is missing.
4. `attach`: join the room, and wait until its document has arrived.
5. `joinTheWhole`: if the file moved meanwhile, join again.
6. Only now is the room `ready`, and only now is the editor bound to it.
7. `storeWhatNobodyStored`: if the room says more than its file, store it.

## What must always hold

Each rule names the code that keeps it and a test that fails without that code.
Each was tried, on 24 and 25 December 2026: the code was broken in the smallest way
that breaks the rule, and the test failed. A backend test is a function in
`backend/wsfs/__tests__/`. A frontend test is a type at the end of the file
named, for example `Rooms.OpenALostRoom` in `rooms.ts`.

### One set of characters

1. **A room is filled once, and a seed sent twice is the same characters.**
   One lock for each file (`Keeper._alone_with`), and a client id made from the
   file and version (`build_first_update`).
   *Tests:* `test_a_settle_that_waited_its_turn_does_not_put_the_room_back`
   (`keeper.py`), `test_a_lost_room_nobody_typed_in_is_seeded_as_it_was`
   (`lost_rooms.py`).
2. **A room that holds text is never seeded.** `plan` in `rooms.py`: what the
   backend didn't put there is brought to the file by its differences.
   *Test:* `test_a_room_left_from_before_says_the_file_once` (`keeper.py`).
3. **A write that the room made is never carried into it.** The browser marks it
   (`inRoom` in `RoomStore.send`). `_commit` tells the keeper before it commits
   (`expect_own`), and moves the standing in the same transaction
   (`remember_base`). `Keeper._bring_to` and `_carry` then leave it alone.
   *Tests:* `Room.StoreWhileHandingOver` (`room.svelte.ts`),
   `connect.write.SharedWrite` (`mutations.ts`),
   `test_a_settle_between_a_room_s_write_and_its_answer_carries_nothing` and
   `test_a_room_s_own_write_and_its_standing_land_together_or_not_at_all`
   (`stored.py`),
   `test_a_member_s_write_landing_as_a_program_s_is_carried_is_left_alone`
   (`keeper.py`).
4. **Only a write applied now moves the standing.** One that is recognized, or
   that came from outside the room, doesn't (`_room_write` in `main.py`).
   *Test:* `test_a_room_s_own_write_sent_again_leaves_the_room_where_it_stands`
   (`stored.py`).
5. **A write from outside is carried in once, and takes out nothing that others
   typed.** `merge` in `rooms.py`, and `Keeper._make`, which looks again before it
   sends.
   It works by whole lines. A line the writer took out goes, unless somebody
   typed in it since: then it stays, whole, beside what the writer put there. Two
   people's changes to one line are both made in it only when they touch different
   words (`_merge_line`). Compared letter by letter, `assert` typed over `pass`
   holds the old word's `ass`, and lost it when the tutor replaced that line.
   What the room holds already isn't put in again, even half typed. A line that
   is only spelled across two others is not held already (`_is_line_taken_apart`).
   The service can take a write in and answer with an error, and the database can
   refuse the room's new standing. So what was sent is remembered until the
   standing says so. The next look at the room finds its characters there, or
   sends the same bytes again (`Keeper._finish_carry`, `become_of` in
   `room_loss.py`).
   *Tests:* `test_nothing_anybody_typed_is_ever_lost`,
   `test_two_people_who_write_over_the_same_lines_have_each_line_whole` and
   `test_a_line_spelled_across_two_of_the_room_s_is_still_carried` (`rooms.py`),
   `test_the_same_text_typed_while_a_change_is_worked_out_is_said_once`
   (`keeper.py`),
   `test_a_write_that_was_sent_and_not_heard_of_is_carried_once`,
   `test_a_write_the_service_takes_in_late_is_carried_once` and
   `test_whatever_the_service_does_and_calls_an_error_is_done_once`
   (`lost_rooms.py`).
   *Not covered:* what was sent is remembered in memory only. If the backend
   stops after the service took the write in and before the standing is
   written down, the write is carried again. Text of it that somebody changed in
   the meantime is then there twice, and text that they deleted is back.
6. **What the service lost comes back as the characters it was, and what somebody
   deleted stays deleted.** `Keeper._make_whole`, from the backend's copy, which
   is made of what was read from the room (`_bring_forward`, `_keep`). Before
   there is a copy, by what the browser says its document held as it stored
   (`Write.room_state`): a room that holds all of that lost nothing. It isn't
   kept as a copy then: a copy holds everything its version of the file says.
   One that says all of the file's text may lack some all the same: it is looked
   for letter by letter, and `total = count` is spelled out in
   `total = price * count`. So a room that says anything else as well has to
   hold all that browser did (`_lacks_some`).
   When a program's write is carried in, the backend adds what the room holds
   after it to what was known before (`_note_carried`). So a line deleted around
   the time of that write stays deleted too.
   A room that holds less than that browser did is left for it to complete,
   until somebody opens the file, or for two minutes (`_AWAY`). What browsers
   have handed over and is still waiting its turn, as behind a service that
   hangs, goes in first (`_handed`). With neither, as
   after a restart, the file's history says. There, a save older than the one
   it was stored over took nothing out (`as_in_order`): pages opened before
   rule 22 held sent such saves. Neither did
   one from a browser that the service had stopped reaching, which had been told
   of a version and not been brought its text (`Keeper._partial`).
   A room is on its way from one version to the next only if each line that
   neither has is one half typed or half deleted (`_are_half_done`). Otherwise
   it has somebody else's typing in it, which is kept. When in doubt that says a
   half typed line beside the whole one, which somebody can delete.
   *Not covered:* a line typed just where the missing text belongs, and which is
   the end of one of its lines (`total = 0` where `    total = 0` is missing), is
   taken for that one half typed as the two are merged (`rooms.py`).
   *Tests* (`lost_rooms.py`): `test_text_somebody_deleted_stays_deleted`,
   `test_text_deleted_before_a_copy_was_taken_stays_deleted`,
   `test_a_line_deleted_as_a_program_writes_stays_deleted`,
   `test_a_line_still_to_come_as_a_program_writes_is_there_once`,
   `test_a_line_typed_in_place_of_a_deleted_one_survives_the_room_going_back`,
   `test_whoever_opens_the_file_finds_a_line_made_shorter`,
   `test_a_browser_still_to_bring_what_it_stored_finds_it_there_once`,
   `test_typing_that_waits_its_turn_behind_somebody_opening_the_file_is_there_once`,
   `test_a_room_lost_as_soon_as_it_was_typed_in_does_not_say_the_file_twice`,
   `test_a_room_that_went_back_with_no_copy_is_judged_by_its_text`,
   `test_a_save_sent_late_is_no_word_that_what_it_lacks_was_deleted`,
   `test_a_line_typed_as_somebody_opens_the_file_stays_on_its_author_s_screen`,
   `test_a_line_missing_from_the_save_of_somebody_who_never_got_it_is_not_deleted`.
7. **A copy of a document is only read back into the rooms it came from.**
   `copyName` in `collaborator.ts` has the generation in it.
   *Test:* `keepCopiesOf.AcrossAReset` (`collaborator.ts`).

### Nobody joins, or stores, an older text

8. **The backend reads a room before anybody joins it.** The `/open` route and
   the token route call `Keeper.check`, not `ensure`, and `Rooms.open` asks
   before it joins.
   *Tests* (`backend/routes/__tests__/collaboration.py`):
   `test_a_service_that_is_down_is_answered_503_and_a_damaged_room_goes_on_in_another`
   for the route,
   `test_a_room_the_service_lost_is_whole_again_before_anybody_joins` for the
   token. For the order, `Rooms.OpenedThroughAnOutage` (`rooms.ts`).
9. **An error from the service is an error, never an empty room.** Each service's
   `document` in `backend/wsfs/collaboration/`, and `Room.joinTheWhole`, which
   doesn't open an empty room over a file with text.
   *Tests:*
   `test_a_room_that_could_not_be_read_raises_rather_than_reading_as_empty`
   (`collaboration.py`), `Rooms.OpenALostRoom` (`rooms.ts`).
10. **An editor is bound to a document only once it has arrived.** `Room.attach`
    waits for it, and `ready` is set after that.
    *Test:* `Room.AgainAfterGivingUp` (`room.svelte.ts`).
11. **A document that may lack something isn't stored over the file.**
    `Room.joinTheWhole` says whether it is whole, and
    `RoomStore.#storeWhatTheFileLacks` waits until the room stands at the file's
    version. That isn't enough when a save landed and the document it was made
    from is still in its author's browser: the room stands there and lacks the
    text. So it asks the backend, which reads the room (`Keeper.is_whole`), and
    stores nothing until the author is back or has been given up on.
    *Tests:* `Rooms.OpenBesideAProgram` (`rooms.ts`), `Room.StoredOnceStill`
    (`room.svelte.ts`),
    `test_a_member_s_look_leaves_the_file_alone_until_its_author_is_back`,
    `test_a_line_made_shorter_is_still_to_come` and
    `test_a_deletion_still_to_come_is_not_stored_back` (`lost_rooms.py`).
    *Not covered:* a deletion that only the file has heard of, once somebody else
    has typed. What a browser sends of its document (`Write.room_state`) counts
    the characters typed, not those taken out. So the backend knows of the
    deletion only while the room has just the characters that browser had
    (`_lacks_a_deletion`). After that, and after a restart, the text that the
    room says besides the file's is taken for somebody's typing, and is stored
    back. The author's browser takes it out of the room again when it is back.
    The save would have to bring what was deleted as well.
    *Not covered either:* somebody who is typing in the file at that moment stores it
    as ever. The author's text is then in the history and in their browser,
    and is in the file again once that browser is back.
12. **A room that is out of touch doesn't write the file.** `Room.#withheld`,
    `isSpeaking` in `wsfs/rooms.ts`, and `RoomStore.send`, which keeps a draft.
    So it must go on asking until it is in touch (`RoomStore.askAgainLater`),
    with the service away too: nobody else would. The server refuses it
    besides: a room's write while the room still lacks one from outside
    (`_is_known_to_its_room` in `service.py`), since its text would take that
    one out of the file for good. It goes by the table, so the keeper's memory
    must never be ahead of that (`Keeper._move_base`, `_check_alone`).
    *Tests:* `Room.WriteWhileDetached`, `Room.HeardAfterAnOutage`,
    `Room.StoreOnceTheHostIsBack` and `Room.StoreBehindTheFile`
    (`room.svelte.ts`), `isSpeaking.Cases`
    (`wsfs/rooms.ts`), `RoomStore.Unstored` (`room-store.ts`),
    `test_a_room_that_has_not_been_given_a_write_does_not_write_over_it`
    (`stored.py`),
    `test_a_standing_the_table_would_not_take_is_written_down_the_next_time`
    (`keeper.py`).
13. **Text isn't written around an open room.** A write by path is refused while
    the file has a room (`refuseIfShared` in `mutations.ts`), and `Rooms` always
    knows the room an editor is bound to: never one that is being put down.
    *Tests:* `connect.SharedRefusesWrite` (`workspace.ts`),
    `Rooms.ReopenWhileClosing` (`rooms.ts`).

### What was typed gets there

14. **The backend is given a browser's document before the text that was typed in
    it,** whether that was saved or kept as a draft. `handOverUnsent` before
    `connect`, and `Rooms.open` for each file.
    *Tests:* `Rooms.OpenAfterTypingOffline` (`rooms.ts`),
    `handOverUnsent.ComingBack` (`unsent-rooms.ts`).
15. **What the service hasn't confirmed goes to the backend with the save, and is
    sent until it is taken.** `RoomStore.#carryThroughHost` and
    `handOverWhatMayBeLost`. The backend keeps it if the service is away
    (`Keeper._keep_for_later`). One that the service will never take, for its
    length as a rule, isn't kept: it would be sent and refused again whenever
    anybody opened the file. The browser is told so (413) and has its draft.
    *Tests:* `RoomStore.HandsOver` (`room-store.ts`), `Room.LosingTheService`
    (`room.svelte.ts`),
    `test_typing_while_the_service_is_away_is_there_next_time_once` and
    `test_the_rest_of_the_typing_is_kept_though_the_copy_is_older`
    (`lost_rooms.py`),
    `test_an_update_the_service_refuses_shuts_nobody_out`
    (`unreadable_rooms.py`).
16. **Typing done before the room opened is merged into it, not put over it,**
    in whole lines, and once though it comes twice: saved as the page went, and
    from the note that the page left. Two edits go into one line only where they
    are to different parts of it. `carryIn` and `merge` in `room-text.ts`. Only
    what differs is written into the room, however much text lies between two
    changes (`deltaBetween` in `delta.ts`): whatever is taken out and put back
    cuts the line of somebody who is typing there. An emoji is changed whole,
    never half of it, which would be stored as `�` (`commonEnds` in
    `common-ends.ts`).
    People go on typing as the room opens, so the caret has to stay in their
    line. The editor is brought to the room's text line by line
    (`editsInPlace`, `caretAfter`): by letters alone, a line that arrives above
    and begins as theirs does is taken for it, and the rest of what they type
    goes into that one.
    *Tests:* `CarryIn.CarriedTyping`, `CarryIn.SameWords`, `CarryIn.LongFile`,
    `CarryIn.WhileSomebodyTypes` and `CarryIn.TypedThrough` (`room-text.ts`), `deltaBetween.FarApart`
    (`delta.ts`), `commonEnds.InASharedText` (`common-ends.ts`).
17. **Once nobody types, the file comes to say what the room does.**
    `RoomStore.noteChange`, and `#retryAfterRefusal` after a save that was
    refused. Saves sent on the next visit are refused if others stored since,
    with nobody in the room, so that visit opens it (`storeWhatRoomsHold`). A
    draft lands in no file at all, so the files that have one are opened too:
    on the next visit, or by the page itself when the file was closed on it.
    The page does that as well for a file closed while its last save was
    waiting (`Rooms.close`). Opening another file in its place closes a file,
    so people do this all the time.
    *Tests:* `Room.StoredOnceStill` (`room.svelte.ts`),
    `RoomStore.AgainAfterRefusals` (`room-store.ts`),
    `storeWhatRoomsHold.ComingBackToOthersWork` (`unsent-rooms.ts`),
    `Rooms.ClosedWhileBehind` (`rooms.ts`).
    *Not covered:* a room opened so has no editor on it, so nothing settles what
    two people did to a JSON file at once. A whiteboard can say something no
    program can read until somebody opens it, which puts it right with nothing
    lost.

18. **Settling a JSON file never takes a whole item that nobody removed.** What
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

### The queue and the server

19. **The server takes a write only if it follows the file's current version.**
    `_cas` in `service.py`.
    *Test:* `test_two_processes_cannot_both_win_one_version` (`two_writers.py`).
20. **A write is applied once, however often it is sent.** `adjudicate` in
    `service.py` looks for its transaction first.
    *Test:* `test_a_room_s_own_write_sent_again_leaves_the_room_where_it_stands`
    (`stored.py`).
    **Everybody hears of it, though its author got no answer.** A commit can land
    and its answer be lost. When the write is sent again, the streams are given
    the workspace's last change (`_tell_again` in `main.py`), and a stream that
    is behind it reads what it missed from the logs (`follow`).
    *Test:* `test_a_write_whose_commit_got_no_answer_is_told_to_everybody`
    (`stored.py`).
21. **A write that is refused is kept,** in its author's history. `decline` in
    `service.py`.
    *Test:* `test_kept_texts_read_back_as_sent_whenever_their_create_lands`
    (`refused.py`).
22. **One write per file is on its way at a time, in the order they were made.**
    `drain` and `materialize` in `writes.ts`. The first waits for its file's
    creation. Each says what its text was made from (`Made` in `outbox.ts`),
    written down the moment it is made: a version the server gave out, or a save
    of this browser's own that is still in front of it. It follows that and
    nothing newer. Sent after a classmate's save it had never seen, it would take
    their lines out of the file.
    For that to be true, whoever reads the file is shown the newest save made
    here from the moment it is made (`asShown` in `workspace.ts`). A file closed
    with its save waiting, and opened again, was shown without it, and the next
    save took it out. `readConfirmed` is what the server says.
    *Tests:* `pump.ChainOfTwo`, `pump.WaitsForCreate`, `pump.AcrossTheirs`
    (`writes.ts`), `connect.reconnect.TypedWhileAClassmateStored`,
    `connect.ownSaves.Reopened`, `connect.ownSaves.CutBetween` and
    `connect.ownSaves.BadAfternoons` (`workspace.ts`), `connect.rescue.AfterTheirs` (`rescue.ts`).
23. **A write that got no answer is sent again until it gets one.** `retryLater`
    in `writes.ts`. When the connection returns, the queue is presented in as
    many requests as it needs (`presentQueue` in `outbox.ts`): one that is too
    large is refused every time, and the workspace would never open again.
    *Tests:* `RetryAlone` (`writes.ts`),
    `connect.ownSaves.MoreThanOneRequestCarries` (`workspace.ts`).
24. **Whatever is in the queue can be read again.** A write is stored as a
    difference only behind one that this page queued. One whose bytes couldn't be
    stored is taken out. One that is about to lose the write in front of it is
    stored whole first. A tab that takes a write out keeps the bytes that another
    tab's is a difference from (`amendOtherTabs` in `indexed.ts`).
    *Tests:* `pump.AdoptedTailIsNotChained`, `pump.StoreRefuses` and
    `pump.DiskFullOnTheWayOut` (`writes.ts`), `bytesWhileStoring.BehindAnotherTabs`
    (`indexed.ts`).

### The page goes

25. **What was typed is on this computer before a request is made for it.** The
    note, in `rescue`. The last words of the document, in
    `Room.storeAsThePageGoes`.
    *Tests:* `connect.rescue.NoteFirst` (`rescue.ts`), `Room.AsThePageGoes`
    (`room.svelte.ts`), which sees that they are kept but not that they are first.
26. **The last save is sent again as itself,** with its own transaction, and
    marked as the room's.
    *Test:* `connect.rescue.WhatTheRoomHolds` (`rescue.ts`).
27. **What a page left is never put over what somebody wrote since.** `actOn` in
    `rescue.ts` merges it, or offers it to the person. What was merged is sent
    as following the version it was merged into, and merged again if the file
    has moved on (`putOnTop`). Through the pump it would follow the newest, and
    the lines stored in between would be taken out of the room as well.
    *Tests:* `connect.recover.EveryKind` and
    `connect.recover.WhileAClassmateStores` (`rescue.ts`).
28. **What waits in a browser is for the person who typed it.** In a lab, one
    student after another uses the same computer. The outbox and the notes are
    kept under the workspace and the person (`keepUnder` in `kept.ts`), and the
    copies of documents under the person (`keepCopiesOf` in `collaborator.ts`).
    What waits is sent when that person opens the workspace there again. The
    next student to open it would have sent it as their own, or lost it where
    they may only read. A page that is still open when somebody else signs in in
    that browser is offered their token. It doesn't take it: it puts what was
    typed on the disk, under its own person, and opens again (`makeWay` in
    `api.ts`, `reopener` in `old-page.ts`).
    *Tests:* `keepUnder.SharedComputer` (`kept.ts`),
    `keepCopiesOf.SharedComputer` (`collaborator.ts`), `authorize.SomebodyElse`
    (`api.ts`).

### The editor and the text

29. **An editor says what its shared text says, after every change to either.**
    `EditorBinding` in `binding.ts` looks, and puts right what differs. The two
    are matched by offsets, so once they differ by one character, all that is
    typed after it goes into the file beside where it was typed on the screen.
    The list of changes that Yjs gives for an event isn't enough to go by. Code
    that writes into the text as it hears of a change (`Moves`, when a card is
    moved while somebody types in it) has its own writing in that list, and is
    then reported a second time.
    *Tests:* `EditorBinding.MovedCard` and `EditorBinding.AnsweredWhileTyping`
    (`editors/code/binding.ts`).
30. **What a browser writes into a shared text ends its lines with `\n`, and an
    editor shows `\n` whatever the text says** (`line-ends.ts`). Python's `csv`
    and files from Windows end them with `\r\n`, and Monaco ends all lines of a
    model alike. One `\r` in the text and everything typed below it goes in a
    character too early, and a file compared with itself is different in every
    line. So `become` and `merge` in `room-text.ts` take each `\r` out of what
    they are given, and `EditorBinding` counts across those in the text. They
    can still come in with a file that has them or from the backend, which
    writes a file's text as it is.
    They are taken out of the text when somebody next types in the editor or a
    program next writes the file, and never because somebody looks at it. A
    person who may only read may not write, and a person who types nothing
    would have a version stored in their name.
    A program that writes `\r\n` into a file somebody has open reads `\n` back,
    and a smaller size. Writing the same rows again is no change. A file that
    nobody has open is stored as it was written.
    *Tests:* `EditorBinding.OtherLineEnds` and `EditorBinding.KeepsLineFeeds`
    (`editors/code/binding.ts`), `showPresence.OtherLineEnds` (`presence.ts`),
    `become.LineEnds` and `CarryIn.FromWindows` (`room-text.ts`),
    `openFilesOverride.RowsFromAProgram` (`override.ts`), `useLineFeeds.AtOnce`
    (`line-ends.ts`).
    *Not covered:* a `\r` alone, which hardly any file has, is replaced and not
    only deleted. Two people who type at the same moment, both the first to,
    leave an empty line too many there.
31. **What people write one after another is never settled away, whether that is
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

## The six files

Read them in this order. The first two are pure, and give the words for the
rest.

1. **[`rooms.py`](backend/wsfs/rooms.py)** decides what a room owes its file
   (`plan`) and merges an outside write into a room that has moved on (`merge`).
   It touches no service and no database, and must stay that way. Don't ask it
   to be clever about what somebody meant: it never removes what was typed, and
   everything it is unsure of it keeps. Its tests make up thousands of edits.
2. **[`room_loss.py`](backend/wsfs/room_loss.py)** decides what a room lost, from
   the copy (`put_back`) or, when the copy is too old, from the text
   (`bring_forward`). It also builds the seed (`build_first_update`). Pure too.
   `bring_forward` is a guess from text, for want of anything better, and
   `as_in_order` gives it the history without what late saves seem to delete.
   Don't use it where there is a copy that is new enough.
3. **[`keeper.py`](backend/wsfs/keeper.py)** does what those two decide. One
   `Keeper` for the process, one lock for each file. `ensure` goes by what it
   remembers and is nearly free. `check` reads the room and is for somebody
   about to join; `is_whole` reads it for a member about to store what they
   didn't type. It must not be asked to judge writes, which is `service.py`'s
   work, nor to wait for the service on the path of a save.
4. **[`writes.ts`](frontend/src/lib/wsfs/writes.ts)** is the pump: one write per
   file on its way, in the order they were made, tried until answered. It knows
   nothing of rooms or Yjs. Don't have it merge, or drop a write because a newer
   one has the same text.
5. **[`room.svelte.ts`](frontend/src/lib/workspace/room.svelte.ts)** is one open
   file's room in the browser: joining, leaving, and whether it may write the
   file (`#withheld`). It must not work out what somebody else's write changed
   and type that into its own document. That is the backend's work, and it is
   done once for everybody. [`room-store.ts`](frontend/src/lib/workspace/room-store.ts)
   (how it stores) and [`rooms.ts`](frontend/src/lib/workspace/rooms.ts) (how it
   is opened) belong with it.
6. **[`rescue.ts`](frontend/src/lib/wsfs/rescue.ts)** is the last attempt as a
   page goes, and what the next page does with what was left. Don't use it on a
   page that is alive: it goes around the queue. Nothing in `rescue` may wait
   for anything.

Beside them, when you need them:
[`early-typing.ts`](frontend/src/lib/workspace/early-typing.ts) (typing with no
room), [`unsent-rooms.ts`](frontend/src/lib/workspace/unsent-rooms.ts) (what an
earlier visit still owes) and
[`collaborator.ts`](frontend/src/lib/workspace/collaborator.ts) (this computer's
copy).

The frontend's tests are at the end of each file, as types: `Expect<Invoke<typeof
f, [args]>, "=", result>` runs `f` and compares. What they call is in the
`*.harness.ts` beside it. Run one file's with `npx vitest run
src/lib/workspace/room.svelte.ts` in `frontend/`, and one backend test with
`./backend/cli/quicktest.sh backend/wsfs/__tests__/keeper.py::<test>`.

## When somebody reports missing or doubled text

First find the file's id. It names the room, the rows and the browser's copy.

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
   "Not saved yet" means that it hadn't.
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
-- the browser made it.
SELECT id, position, user_id, timestamp, size,
       to_timestamp(('x' || left(replace(id::text, '-', ''), 12))::bit(48)::bigint / 1000.0) AS typed
  FROM wsfs_text_content
 WHERE entry_id = '<file>' ORDER BY position;
SELECT transaction, user_id, timestamp, reason, cleared FROM wsfs_refused_text_content
 WHERE entry_id = '<file>' ORDER BY timestamp;
```

A `reason` of "the client had not shared this" is a draft.

| What you find | What it means | Look at |
|---|---|---|
| A version has the missing text and a later one doesn't | Somebody or something took it out, and the later version's `user_id` and time say who. Restore the earlier version. | Who wrote the later one: a tab that joined an older room, a program, the tutor |
| The same, and the later one was `typed` well before it was stored | A page from before rule 22 held sent a save that had waited after a version it had never seen. Nobody deleted anything. The room has it all, and opening the file stores the whole. | `storeWhatRoomsHold`, `as_in_order` |
| The same, in a whiteboard, notebook or other JSON file, and it is a whole item | Its author removed it, or a browser settling the text took it with something else that was removed. | Rule 18 |
| No version has it, a refused row does | The write came after another. The tab should have stored again. | `#retryAfterRefusal`, `#storeWhatTheFileLacks` |
| Only a draft has it | The room was not open, or out of touch, when it was typed, and that browser has not been back in the workspace since. When it is, the file gets it. | `Room.#withheld`, `EarlyTyping`, `lastUnsentTyping` |
| Nothing on the server has it | It never left the browser | That browser's outbox and its copy of the room |
| Nothing is missing, and the letters of two lines are mixed | Two people typed at one spot and carried each other's carets along | `placesOf`, which keeps a caret by the letter on its left. One line cut in two by another is the case that is left ([COLLABORATION.md](COLLABORATION.md)): somebody pressed Enter at its end while it was being typed. |
| Nothing is missing, one line is in two or three pieces, and the pieces are far apart | A browser took a long stretch of the text out and put it back, while somebody typed in it. In the room, one client has a block of old lines as its first insertion. | Rule 16 |
| It is there twice, from one version to the next | Two sets of characters met in the room | The log lines below, at that time |
| The version is right and the screen isn't | The room is behind its file, or has more | `wsfs_rooms.base` against the file's `content_version` |

**Then the backend's log** (`backend/backend_logs`, or
`./backend/cli/prod-compose.sh logs app`). The keeper writes a warning whenever
it puts text of its own into a room, other than to fill it. Each begins
`room <file's id>:`.

| The line says | It means |
|---|---|
| `carrying a write from … to …` | A write from outside was merged into the room. Ordinary after the tutor or a program wrote. **If only a person was typing, this is where a doubling comes from.** |
| `standing put back behind its own write …` | The room had made that write itself. Nothing was sent. |
| `the service had lost some of what it held; put back` | From the copy, as the same characters. |
| `went back behind …; brought forward by its text` | There was no copy new enough, and the room lacked something the last save held. These are new characters, which a browser's old ones can stand beside. A structured file is mended by whoever has it open: a missing comma goes in, and an item that is there twice becomes one. |
| `the service is away …; a client's update is kept for it` | A hand-over went into the copy. |
| `the service won't take what its copy has beside it` | The service allows shorter updates than the copy needs (Y-Sweet: `--max-body-size`). The file opens, without what only the copy has. |
| `no copy could be taken` | Usually the service is away. The next save tries again. |
| `held text this host never put there` | The service still had a room from an earlier time. |

Caddy's log (`backend/caddy_logs`) has every request, and shares its
`X-Request-Id` with the backend's.

**Then the browser, if you have it.** Developer tools, Application:

- IndexedDB `wsfs:<person>:<file>`, or `wsfs:<person>:<generation>:<file>` after
  a reset of the rooms: this computer's copy of the document.
- IndexedDB `wsfs`: the outbox, for every workspace and person that used this
  browser. `wsfs:aside`: notes of what was typed with no room.
- Local storage `wsfs:…:last:…`: a closed page's last words.
  `wsfs:stash:…`: a note of text, from a page with no room for the file.
- The console: `room … did not open; trying again`, and `this machine's copy was
  not handed over`.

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

- **Settling with `ensure` when a file is opened,** since it is cheaper than
  `check`. `ensure` goes by memory, and a service that lost a room is just when
  memory is wrong.
- **Seeding with an ordinary new document.** The seed's client id comes from the
  file and version (`seeding_client`), so a seed sent twice is the same
  characters. With Yjs's random id it is the text twice.
- **Working a write out again when sending it failed.** The service may have it.
  Made again it is other characters, beside text that somebody has gone on with.
- **Diffing the room to the file's text** instead of merging by the three texts.
  Whatever was typed since the last save would be the difference, and be removed.
- **Merging a hand-over by applying it to a document.** Yjs sets aside an update
  whose earlier characters are missing, and it isn't in what you then encode.
  `merge_updates` keeps it.
- **Copying what was sent rather than what the room holds.** Y-Sweet gives the
  backend's characters another client id. The copy would be a second set.
- **Reading an error from the service as an empty room.** It would be seeded, and
  the text would be there twice when the service was back.
- **Moving a room's standing after the commit, or on the browser's word.** If
  that step fails, the room stands behind its own write, which is then carried
  into it.
- **Running a second process.** The lock for each file's room, and the list of
  writes a room made itself, are in the keeper's memory, and a stream hears only
  of its own process's commits. `refuse_to_split_the_brain` stops
  `WEB_CONCURRENCY` above 1 at startup. It can't see uvicorn's `--workers`.

**In the browser**

- **Binding the editor before the room has synced,** to show it sooner. The
  binding makes the editor say what the document says, which is nothing yet. The
  editor is on screen already, on the file's text. What is typed there is
  carried in.
- **Merging an outside write into the document here,** since the browser has
  both versions. Every browser would do it, each with its own characters.
- **Taking an empty document to mean an empty file.** It may be a room that was
  just lost. An empty state vector is one nobody ever wrote in, and
  `joinTheWhole` doesn't open that over a file with text. Text that was deleted
  leaves its clients behind, and is a real edit.
- **Dropping a write from the outbox when it is answered.** It stays until the
  stream brings it, or the page would show the file without it for a moment. The
  write behind it is also stored as a difference from it. (A draft and a refusal
  do go at once: no event follows them.)
- **Making the two orders in `writes.ts` the same.** `captureWrite` writes the
  row and then the bytes, so that a tab that dies leaves a sign that something is
  missing. `materialize` writes the bytes and then changes the row, so that a
  full disk leaves the row as readable as it was.
- **A new transaction for the write in `rescue`.** The first may have arrived.
  Sent again under its own id it is recognized. Under a new one it is a second
  write that follows the wrong version.
- **Sending the request before the note in `rescue`,** or awaiting anything
  there. The page may be gone at the next line.
- **Sending the saves first on the next visit.** The backend would find the file
  ahead of its room and carry the text in, as new characters. The browser's own
  copy would then stand beside them.
- **Not storing while `isHandingOver`.** It looks like a reason to wait. But it
  is true whenever the service is away, and then the file is what keeps the text.
- **Storing only what the person here typed.** Whoever made an edit stores it,
  and that alone can leave the file short of what everybody sees. The comparison
  once all is still (`RoomStore.noteChange`) is what finds it.
- **Removing "only if it is still this room"** in `Rooms.close`, or `isClosing`.
  People close a tab and open the same file again while the first is still being
  written to disk.
- **Trusting the service's own word for "synchronized".** Each provider wrapper
  says what it relies on, and Liveblocks' and Y-Sweet's differ
  ([COLLABORATION.md](COLLABORATION.md#when-the-service-loses-something), "What
  this relies on from the service").

## Before you change any of it

1. Find the rule above that your change touches, and run its test. Then break the
   code on purpose and see that test fail. If it doesn't, write one that does
   first.
2. Run the whole backend suite and the frontend's tests of
   `src/lib/wsfs` and `src/lib/workspace`.
3. If you changed how JSON files settle, run the tests of `src/lib/json` and
   `src/lib/editors`.
4. Run `service-away.mjs` with `COLLABORATION=y-sweet`, and `storm.mjs`. The tests
   have stand-ins for the service and the browser. These use real ones.
5. If a rule changed, change this page in the same commit.
