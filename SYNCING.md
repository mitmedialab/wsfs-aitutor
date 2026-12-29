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
- The tour, which tells it as a story beside the code:
  [tour/guide/02-saving.md](tour/guide/02-saving.md) is the outbox and how a save
  is stored, and the chapters from
  [03-who-has-what.md](tour/guide/03-who-has-what.md) to
  [13-limits.md](tour/guide/13-limits.md) are syncing.
  [10-history.md](tour/guide/10-history.md) is a file's History.

**The rule all of it serves: nobody loses what they typed, and what somebody saw
when they saved can always be read back.**

## The idea

**wsfs has the files. The documents' host has the typing.**

- **wsfs**, the part of the backend in [`backend/wsfs/`](backend/wsfs) (Python),
  controls the file system and its versions: creating, renaming, moving and
  deleting files, their content versions, and snapshots. It says what a file says
  and who may open it.
- **The documents' host** ([`hocuspocus/`](hocuspocus)), a small Node service
  beside it, controls live collaboration and nothing else. It merges what
  everybody types in a file and sends it to each other.
- **The browser** has its own copy of the file's Yjs document, in memory and on
  its computer's disk. An editor is bound to that copy.

**A version is what one client could see at that moment.** Browsers are clients of
wsfs, and **the host is one more.** It submits the text it merged, and wsfs decides
whether that becomes what the file says. wsfs works without the host: files are
opened, saved, written and run while it is away. One thing waits for it. Once a
program, the tutor or a restored version has written a file that people type in,
typing doesn't change what the file says until the host has merged that write. Each
save is stored meanwhile, beside the file, and what was typed is in the file when
the host is back ([A write from outside](#a-write-from-outside)).

The host isn't used for versioning. It may keep its working state, so that it can
put a document down, or be stopped, and go on later. That state is each document's
bytes. They are in Postgres, handed to the backend, which never reads them
(`wsfs_documents`).

**Two questions are kept apart.**

*What did this person's screen say?* A **save** answers that. It is the exact text
on its author's screen, stored to the letter under an id the browser made. Nobody
else's typing changes it, and it is kept whatever becomes of it. A snapshot
names saves.

*What does the file say?* The newest version (the **head**) answers that. It is the
newest save or write whose author knew the head before it. Where people typed at
once, it is what the host says their merged document says, once they pause. That
version was on nobody's screen, so it has no author, and says that it is a merge
([Where a version came from](#where-a-version-came-from)).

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
whole text and no characters. The text is a version at once. What it changed is
worked out on the backend when the host asks
([`merge.py`](backend/wsfs/merge.py)), and the host makes that in the document,
once.

## The words

- **File.** What the backend stores: an append-only list of versions in
  Postgres (`wsfs_text_content`).
- **Version.** What the file said at one moment. Its id is the **transaction**
  id, which the browser makes before it sends anything. So the same write can be
  sent twice and be stored once. A version made of the host's text has an id the
  backend made.
- **Origin.** What a version was made for, or by (`Origin` in
  [`models.py`](backend/wsfs/models.py)).
- **Head.** The newest version: what the file says now.
- **Document.** The file's Yjs document (`wsfs_documents`: its name, its bytes
  and their revision, and which host loaded it last). A file that nobody has opened in an editor has none.
- **Document's name.** The id of the version the document began at.
- **Seed.** What a document says before anybody types in it: that version's text.
- **Room.** Where the host serves one document, named `{file}-{document}`
  (`name_room` in [`host.py`](backend/wsfs/host.py), `nameRoom` in
  `room.svelte.ts`). In the browser, `Room` is the class that has one open file's
  document, whether or not the host can be reached.
- **Save.** What a browser sends of an open file: the text on screen, and a Yjs
  update (`Save` in [`contract.py`](backend/wsfs/contract.py)).
- **Kept beside the file.** What becomes of a save whose author had not seen the
  head, and of any save while a write from outside waits to be merged. It is answered `{"rejected": false, "draft": true}`, can be read by its id
  like a version, and never becomes what the file says.
  Its author, and nobody else, finds it in the file's History, as "kept beside the
  file" ([`history.py`](backend/wsfs/history.py), `nameStanding` in
  [`versions.ts`](frontend/src/lib/workspace/versions.ts)). A few in a row are one
  line there (`gatherBursts` in [`history.ts`](frontend/src/lib/wsfs/history.ts)).
- **Update.** The characters a save carries. The backend keeps them
  (`wsfs_document_updates`) until the host says that it has them.
- **Write from outside.** A whole text, for a file that is written from outside its
  document: by a program, the tutor, a restored version (`Write`). In a file with a
  document it is a version at once, and **waits** until the host has merged it: a
  row of `wsfs_document_updates` that names two versions, the one it replaced
  (`base`) and its own (`after`).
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
   | `content_version` | the newest version of the file that is known to be in this document (rule 2), or the save before, while that has no answer |
   | `update` | the characters the backend isn't known to have (`#beyond`), whoever typed them |
   | `origin` | what the save was made for |

   `origin` is said by whoever causes the save: `typing` for a pause, `run` and
   `question` for the save a run or a question to the tutor makes of what is in no
   version yet (`submitSnapshot` in
   [`snapshot.ts`](frontend/src/lib/workspace/snapshot.ts)), `leaving` as the
   file or the page is closed, and `rescue` for a save that has nothing of this
   person's own in it. **Whose words a save carries decides that**
   (`RoomStore.#madeFor`): if something typed on this page isn't known to have been in
   the file, the save is this person's `typing`, or made because they are `leaving`,
   whatever of others' it rescues with that. What this computer alone had as the file
   was opened counts as theirs, from an earlier visit. A run and a question say what
   they are, whoever typed. It waits in the outbox, and in what a page leaves on
   its computer, with the save it belongs to. So a save sent after a reload still
   says why it was made. *Tests:* `SharedTextFile.SaysWhyItWasMade`
   (`open-file.svelte.ts`), `RoomStore.OutlivesTheService` and
   `RoomStore.KeptOfOthers` (`room-store.ts`), and `connect.save.BehindAnother`
   (`mutations.ts`).

6. `save` in [`mutations.ts`](frontend/src/lib/wsfs/mutations.ts) mints the
   transaction and gives the save to `Pump.write` in
   [`writes.ts`](frontend/src/lib/wsfs/writes.ts), which puts it in the outbox and
   sends one per file at a time.
7. `POST /transactions` reaches `apply_within` in
   [`main.py`](backend/wsfs/main.py). `open_submission` locks the workspace's
   row. `_apply_save` in [`service.py`](backend/wsfs/service.py) does the rest,
   in one transaction:
   - If `content_version` is the head, and no write from outside waits, the text
     is a new version, and the head.
   - So it is when the save names an older version and its text is the head's,
     to the letter. The host made a version of what somebody typed before
     their own save of it arrived: theirs is their version of the same text.
   - Otherwise the text is kept beside the file (`_keep_beside`). Its author,
     and nobody else, finds it in the file's history as a draft that says why.
   - Either way the update is kept for the host (`documents.hand_in`), and the
     document says that the host owes it a look (`documents.owe`,
     `wsfs_documents.owed_since`).
8. Once that is committed, `Submission.commit` tells the host of the save
   (`pull`). **The host comes for every save,** even one that brings nothing new.
   A page can hear of a version by the workspace's stream before its words have
   come by the websocket. What it saves then names the head and lacks those
   words. The host answers a `pull` by storing its document once more, and then
   the file says what everybody typed. Nobody waits for that. **A `pull` only
   saves time.** That the host owes the document a look is stored in the
   transaction that made it so: with every save, every undelete, every write
   from outside, and every store of the host's own while people type. Only a
   store with nobody typing and nothing waiting pays it. The host asks for all
   it owes as it starts and every 30 seconds (`LiveDocuments.sweep`,
   `GET /internal/documents/waiting`, the one that has waited longest first), so
   a `pull` that is lost, or that the host fails at, costs that long and nothing
   else.

So a save needs no host, and never waits for one.

### To Postgres, as the document

9. The host stores each document it has open: a second after the last change, and
   every five seconds while people go on typing (`TIMING` in
   [`documents.ts`](hocuspocus/src/documents.ts)). It also stores when the last
   person leaves, and as it is stopped. A store is a `PUT` to
   [`internal_documents.py`](backend/routes/internal_documents.py) of the
   document's bytes, its text, which of the waiting updates those bytes have, each
   by its key (`absorbed`), the write from outside that they have now if there is
   one, by its key (`wrote`), and whether nobody is typing (`quiet`).
10. `hold_document` in `service.py` stores the bytes, and lets go of what they
    have. **What the host sends becomes the head by a rule of its own:**

    - its document is still the file's, by name;
    - it is the host that loaded the document last (`loader`, below);
    - its `revision` is newer than the one stored;
    - it is `quiet`, and nothing waits that it hasn't got, neither an update nor a
      write from outside;
    - and it says something else than the file does.

    The host need not have seen the head, as a person must. It answers for what it
    was handed, not for a screen. While something waits there is no version: the
    file would lose what somebody just saved or wrote. The answer has all that
    waits. The host takes it in and stores again.

    **Only the host that loaded a document last stores it.** A host gives
    itself an id for each document it loads. It says it as it loads
    (`?loader=`) and with every store (`loader`), and not when it only asks
    what waits: that and a store can be on their way at once, and a dead host's
    question must not take the document back. The backend writes down who loaded
    last (`documents.claim`, `wsfs_documents.loader`) and answers anybody
    else's store 412 with nothing changed, once it has seen that there is such
    a file (else 404) and that this is its document (else 409). A
    host that died with a store on its way, which has a write from outside in
    it, would otherwise have that taken after the next host loaded the
    document with the write still waiting, and the write would be in the
    document twice. A revision can't tell: the dead host's is the newer. A host
    that is alive and is answered 412 loads again and stores again.
    *Tests:* `test_a_host_that_another_has_loaded_after_stores_nothing`,
    `test_a_host_that_has_not_loaded_a_document_stores_nothing_of_it`,
    `test_a_host_that_only_asks_what_waits_does_not_take_the_document`
    (`documents.py`), and the histories' `host_dies_with_a_write_on_its_way`
    (`protocol.py`).

    That version has the origin `merge` and no author. Stored again with the
    same text, as when the first answer was lost, it makes nothing, and
    everybody is told of that version once more (`_tell_again`).

When one person types alone, their saves are the versions, and the host's text is
the same: it adds none, unless it is the quicker. Then its version comes first,
with no author, and the person's save of the same text is a version after it,
with their name (step 7). When two type at once, one save is the head, another is
kept beside, and a second after they pause the host's text is the version that has
both. In between, the head can lack a classmate's words for about a second.

### Everybody hears

11. The workspace's stream tells every browser that the file has a new version,
    and which document it has. `applyEvent` in
    [`workspace.ts`](frontend/src/lib/wsfs/workspace.ts) updates the browser's
    view, and takes the save out of the outbox if it was its own. A save kept
    beside makes no event: its answer takes it out.
12. `Room.hear` in
    [`room.svelte.ts`](frontend/src/lib/workspace/room.svelte.ts) notes the
    version (`RoomStore.hear`). **To hear of a version is not to have it.** A page
    that is connected to the host gets the characters from there, and right after
    them, on the same websocket, a message that says which version the document
    has all of by now: `{"includes": "<version>"}` (`onStateless` in
    `collaboration/hocuspocus.ts`, `RoomStore.include`). The host sends one after
    each store and pull that the backend has answered, and to each page as it
    comes. If none names the version within a few seconds, the page asks the
    backend for the document (`Room.catchUp`), connected or not: once for all the
    versions it heard of meanwhile.

### A write from outside

A program, the tutor and *Restore* have a text, and the version they read it at.
**The file says it at once. The host is asked nothing, and may be away.** In
`_apply_write`, in one transaction:

- **The text is the file's next version,** as the writer wrote it.
- **If the file has a document,** the write also waits for the host
  (`documents.wait_for_merge`), as `{base, after}`. After the commit the host is
  told (`pull`).
- **Bytes over a text** end the document and all that waited for it
  (`documents.end`), and everybody is put out of its room.

**A program that runs on a person's page** has the workspace's files
(`filesystem` in [`adapters/kernel.ts`](frontend/src/lib/wsfs/adapters/kernel.ts)),
in every language. What it reads is what the page shows: a file's document, if the
file is open in a tab there and its document is here, and otherwise the version in
`Workspace.shown`.

**A write of its takes out only what the program had read.** The text that it had read
comes with each write (`madeFrom` of `FileSystem.Put` in
[`fs.ts`](frontend/src/lib/kernels/python/fs.ts)). **It is what the program knows of the
file, and not what the file says at that moment,** unless the program is handed just
that.

- **Python** ([`emscripten-fs.ts`](frontend/src/lib/kernels/python/worker/emscripten-fs.ts))
  goes by one of two texts:
  - *It opens a file so that it is loaded* (`"r"`, `"r+"`, `"a"`, `"a+"`). What it writes
    there is made from the text that it was handed. That is kept with the open file until
    it is closed (`Held`), since the program may read the file once more meanwhile, after
    somebody typed in it. Two that have opened the same version hold one text, as on a
    disk.
  - *It replaces or removes a file without reading it* (`"w"`, `"w+"`, `os.truncate`,
    `os.replace` or `os.rename` over it, `os.remove`). That is made from what this run
    last read or wrote there, by whichever open file (`lastKnown`). `text =
    open(p).read()`, and later `open(p, "w").write(text + row)`, is made from `text`,
    whatever was typed in between. If the run never read or wrote the file, it is made
    from what the file says now: such a program replaces it, whatever is there.

  To ask for a file's size, or whether it is there, or to list its folder, is not to read
  it. A run begins knowing nothing, and a notebook's cells are one run.
- **C, C++ and Go** are given all files as the program starts, and what each was read as
  goes back with what the program wrote over it.
- **A file that wasn't there as the program made it** has nothing to hand back, and says
  so.

Then:

- **The file is open in a tab there:** what the program changed of the text it read is
  changed in the document (`override.ts`), as typing is, and is done at once. It is
  worked out by whole lines (`mergeLines` in
  [`delta.ts`](frontend/src/lib/wsfs/delta.ts)). What was typed since stays. A line
  that both changed is there twice, as each has it (rule 8).
- **It isn't open there:** the write is a `Write`. If the file still says what the
  program read, it names the version that says so, and the backend refuses it if there is
  a newer one, which this page hasn't heard of (rule 17). If the file says something else
  by now, what the program wrote is kept as a draft, and it gets an error. So it goes
  with the next write as well, until the program reads the file again.
- **The program goes by there being none,** and there is one by now. That isn't written
  over: what the program wrote is kept as a draft, and it gets an error. A file that
  can't be read can't be opened either, not even to empty it. A C++ program that ran
  without a file, say, since it is too large, writes nothing over it: the terminal says
  why, and nothing is kept.
- **It deletes the file.** If the file says something else than the program last knew, it
  isn't deleted, and the program gets an error.

**"It can't be read now" is never said as "there is no such file".** A program that
hears that begins the file anew. Whether there is a file, and whether it is a folder, is
known from the tree alone (`look` of the file system), and never waits for a text: Python
asks it of every name in a folder, for every import, so one file that can't be read must
not stand in the way of the others. A size that can't be had is -1, and no error, since
`os.path.exists` asks for it. If a file's text isn't here, the program waits for it, however long the backend is busy or
out of reach (`readInTheEnd` in
[`adapters/index.ts`](frontend/src/lib/wsfs/adapters/index.ts)). If the backend says
that it can't be read, Python gets an `OSError`, and the terminal says why. A C, C++ or
Go program is given all files as it starts: it runs without that one.

For a `Write`, the program waits for what the backend says of it **in the end**
(`makeChange`, in the same file). It is never told
"failed" of a write that may still be made, nor "done" of one that was refused:

- **The backend is busy or out of reach:** the program waits, with no limit, and
  goes on when the write lands. After most of a second the terminal says what it
  waits for (`holding.ts`).
- **The backend refuses:** the program gets a `PermissionError`, and the terminal
  says why. What it wrote is in the file's History. If it was making the file, there is
  none, and no History: the terminal says that it was not made.
- **Stop** gives up on the write (`Workspace.withdraw`), and on a read. Whoever makes a
  file system for a program has to say how its waits are ended (`Hold`, and `onStop` of
  both kernels), and the types require it. A C, C++ or Go program's files are written
  one after another once it has ended. Stop ends that too: no other file is written,
  and the terminal names each. A request that was already
  sent when Stop is pressed is left alone, and may still land. After that this page
  sends nothing more of the write: not from the queue, and not as the next try of a
  request that was turned away (`IsWanted` in `transport.ts`). The terminal says that
  it may not have been saved. In two cases it is sent all the same: something was
  made on top of it on this page, such as typing in that file since; or another
  window of the workspace was opened while it waited, and found it in the outbox.
- **The page goes** as the program waits: the write is in the outbox like any other,
  and the next visit sends it.

`open(path, "w")` is one write, made when the file is closed, with all that was
written (`emscripten-fs.ts`). Emptying the file first was a write of its own, which
could land when the one with the text didn't. A file that a program leaves open is
written when the program ends, unless it was stopped.

**Then the host merges it into the document, exactly once.** For each write that
waits, the oldest first (`LiveDocuments.#mergeAll` in `documents.ts`):

1. In one moment it takes the document's text and makes a **copy** of the
   document.
2. It asks the backend where the writer's change goes in that text:
   `POST /internal/merge` (`merge_for_host` in `main.py`, `place_change` in
   `service.py`). The answer is a list of edits. Nothing is written and no
   workspace is held for it. The edits are made in the copy.
3. It takes into the copy what was typed meanwhile, and **stores the copy,** saying
   which write it has (`wrote`). The backend lets go of the write in the
   transaction that stores the bytes.
4. Only when that is answered does it make the change in the document that people
   have open. **Now it is on their screens.**

Before step 3 nobody has the write's characters. After it the stored document has
them. So a host that dies at any point leaves the write waiting, or leaves a
document that has it. If the answer to step 3 is lost, the same copy is stored
again. If people typed meanwhile, the quiet store that follows makes a second
version, a merge, that has both.

**While a write waits, everybody's saves are kept beside the file,** whatever
version they name (`_apply_save`). A page may have heard of the write and not have
its words, and would put the old text back. What was typed waits for the host like
any update, and is in the file once the host has merged.

**While the host is away,** the file says what the writer wrote, and the tutor is
told that it was written. An editor that has the file open doesn't show the write
until the host is back, and a run or a question from that page is about what its
screen says. Nor does an editor show it that opens the file meanwhile:
`open_document` in `main.py` answers the document as it is stored, and as
its `version` the one before the oldest write that waits.

A page that isn't connected to the host asks for the document again until its
version is the file's, less and less often (`RoomStore.#follow`): nobody tells it
when the host has merged. That holds for a page that can't reach the host though others
can. What it has typed it saves once, and not again on the same version, which
would only be kept beside again. Its toolbar says "Saved, not live" meanwhile.

**A write that can't be read any more,** because its version is damaged, is answered
410. The host lets go of it without making anything of it, and its log says so. The
next version says what the document does, without the write. The write stays in the
file's history.

### Where a version came from

Every version, and every save kept beside, refused or drafted, says what it was
made for: `origin`, in the four content tables. The database takes no new row
without one (`build_origin_check` in `models.py`).

| `origin` | What it was made for | Who sets it |
|---|---|---|
| `typing` | a pause in the typing | the browser. A save that doesn't say is this |
| `run` | the person ran a file | the browser: `submitSnapshot` in [`snapshot.ts`](frontend/src/lib/workspace/snapshot.ts) |
| `question` | the person asked the tutor something | the same |
| `leaving` | the file or the page was closed | the browser: `SharedTextFile`, `RoomStore.rescue` |
| `rescue` | a page saved what the document had and the file lacked, typed by others or by nobody known (rule 12). The version is the saver's all the same: it is what their page showed. History says "saved from the shared document" | the browser: `RoomStore.#madeFor`, for the saves that nobody asked for (`look`, `sendWhatIsLeft`, `rescue`) and for what a page that nobody typed on keeps of a file that is something else now |
| `write` | a person wrote the whole file: an upload, a new file, a program that ran on their page | the browser. A write that doesn't say, and a create, are this. The backend, for the files somebody asks it to add (`add_files` in `main.py`) |
| `restore` | an earlier version was brought back | the browser: `restore` in [`mutations.ts`](frontend/src/lib/wsfs/mutations.ts) |
| `tutor` | the tutor wrote it | the backend: `FolderWriter` in `backend/llms/tutor/mounts.py` |
| `program` | the system wrote it: starter files, settings, placed files, copies of a workspace | the backend: `place`, `revise` and `clone_within` in `main.py`, unless told otherwise |
| `merge` | the host put together what several people typed | the backend: `hold_document` |

A request that claims one of the last three is answered 422 (`StatedOrigin` in
`contract.py`). `Submission.origin_of` settles which it is.

**A merged version has no author** (`user_id` is null, and the table allows that for
a merge alone). So every version that has one is what that person's screen said, or
what they, the tutor or a program wrote whole for them. Each reader says it its own
way:

| Where | What a merged version shows |
|---|---|
| The History dialog (`nameOrigin` and `nameSaver` in [`versions.ts`](frontend/src/lib/workspace/versions.ts)) | "merged typing", and no name |
| The tutor's `file_history` (`MERGED` in `backend/llms/tutor/workspace.py`) | "by nobody (it is what people typed at the same time, put together)" |
| A settings file's panel (`SavedVersion` in [`watch.py`](backend/wsfs/watch.py)) | since when it is in effect, without "saved by" |
| The workspace's stream (`StreamEvent`) | `origin: "merge"`, and no `user` |
| A person's export (`backend/scripts/export_person.py`) | `"origin": "merge"`, and `by` is null |

A version made before versions said this has a null `origin`, and shows its author
alone.

## Opening a file

`Room.#open` goes in this order:

1. **Which document?** The one the server said the file has, or, where nobody has
   opened it, the one named after the version it is at (`Rooms.documentOf`).
2. **This computer's copy of that document** is read into it (`persist`). If this
   computer also has another document of the file, the file was remade or a backup
   was put back. What such a copy says and the file doesn't is then kept in this
   person's history (`Room.#keepFormers`), unless nobody ever typed there, and nothing
   else is done with it. Each copy is known of (`persist.documentsOf`) until what it
   had is stored, and again as soon as a tab types there that hasn't heard yet
   (`Copy.handOver`).
3. **The seed.** With no copy, and the file still at the version the document is
   named after, the document begins here (`seedOf` in
   [`seed.ts`](frontend/src/lib/workspace/seed.ts)). It is given that version's
   text (`Rooms.seedText`), also while this browser shows something else for the
   file: a write of its own that waits. If this browser doesn't have that text, the
   document comes from the backend. Nobody has to be asked. The
   host makes the same characters (`buildSeed` in
   [`seed.ts`](hocuspocus/src/seed.ts)), because both take the client id from the
   document's name. A test on each side holds the same bytes.
4. **If that says what the file says,** the room is `ready`: an editor is bound to
   it and may be typed in. If the copy says something else, the backend gets a
   second and a half to answer first.
5. **`POST /documents/{entry}`** brings all that the backend has of the document:
   its bytes or its seed, and the updates that wait for the host. (Not the writes
   that wait: only the host makes those of a document.) It is asked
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
   files in one pass. Each knows which version its text on screen came from
   (`SharedTextFile.version`): before its document is here, the one that the panel
   first read, however far the file has moved on. Where the person has typed, or no
   version is known to say what the screen says (a classmate's last word, say), it
   saves the file there and then. It has the save's id at once, and waits for
   nothing.
2. `Workspace.snapshot` in [`snapshots.ts`](frontend/src/lib/wsfs/snapshots.ts)
   names that save or that version. Of a file that isn't open it names the version that
   this browser shows for it. **Which
   version it shows and what that says is one answer** (`Workspace.shown`), for the
   editor, for a snapshot and for whoever reads the file. It is what a write of
   this page's own says as long as that waits and could still be the file's, and
   what the file is at otherwise. It queues the snapshot there and then, in the outbox like anything
   else, so it outlives an outage and the page. It may reach the server before the
   saves it names. Only the create of a file it names always goes first.
3. **The server keeps the snapshot as it names things,** also a save that it hasn't
   received (`differences_in` in [`records.py`](backend/wsfs/records.py)). It
   leaves out a file that isn't in the workspace, and refuses a snapshot that
   names none that is.
4. **Each name is looked up when the snapshot is read** (`reconstruct_filesystem` in
   [`reconstruct.py`](backend/wsfs/reconstruct.py)). Once the save has landed, it
   reads back to the letter, whether it became the head, was kept beside or was
   refused.

**Until then the name is unresolved, and that is what is said.** No other version is
shown in its place. The reconstruction lists it in `unresolved_versions`. The tutor
is told that the file's "text has not reached the server yet" (`NOT_ARRIVED` in
`backend/llms/tutor/workspace.py`). If a browser loses a save before it was sent,
the name stays unresolved for good.

**A run** is recorded against its snapshot whether or not either has been answered
([`recording.ts`](frontend/src/lib/workspace/recording.ts)). **A question to the
tutor** waits up to 15 seconds for the server to have its snapshot and the saves of
what is on screen, so that the tutor can read them (`SAVES_WAIT_MS` in
[`tutor-question.ts`](frontend/src/lib/workspace/tutor-question.ts)). After that it
goes with its snapshot if the server has that, and without the code files if not.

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
| **Host away, backend here.** | This browser, and the backend, which has each save's text and characters. Others see it when it is saved. | The same. If it was kept beside, the page takes in what the backend has and saves again, and that says what both make (`RoomStore.look`). If something was written from outside meanwhile, the file says that, every save is kept beside, and none is sent twice. | The provider reconnects by itself. The host takes in what waited, writes from outside too. |
| **Backend away, host here.** | The host, and each browser. | Waits in the outbox, tried again after half a second, up to every 30. | The saves land in their order. The host tries its store again until it is taken, and puts no document down before that. |
| **Both away.** | This browser: the document, IndexedDB and the outbox. | Waits in the outbox. | The same. If the tab was closed, the next visit opens the file on this computer's copy, and sends the outbox and whatever is in no save. |
| **Tab closed in the middle of sending.** | Whatever had it as the page went: see below. | Sent once more by `rescue`. | The next page to open the workspace on that computer finishes it. |
| **Host killed.** | Each browser that has the file open, and the backend, up to the last store, with every save and every write from outside. | The same. | The host starts with what is stored and what waits. Each browser brings what it lacks. |
| **Backend set back** to a backup. | The browsers, for what was typed since. | Kept beside, since the version it names is unknown. | The page hears that the file is at a version it was at before, or that its save was kept beside. Or its connection was cut, and the file is at any other version since. It counts nothing as stored then until the backend has said what it has, and brings the rest, though nobody types again (`RoomStore.hear`, `RoomStore.#hearAnswer`). If the page goes or the file is closed meanwhile, it saves what it has: what was typed there in any case, and what others typed if the file is known to lack it. Also while the host is there, and whatever the host says of that version, before or after: the host has it all, and doesn't know that the backend hasn't (`RoomStore.look`). |
| **Backend set back to before the file was made.** | The browsers that have it open. | Refused: there is no such file. | Each of those browsers makes the file again from its text, and one file comes of all that (rule 19). |
| **The file has another document.** Bytes were written over the text and then text again, or a backup from before the document was put back. | The file. What this browser had, and the file doesn't say, is in its author's history. | Refused, and its text kept. | The page goes on in the new one. If its screen said something else than the file does now, that text is kept in this person's history, whatever the backend had of it before. The page says so if any of it was typed there, or on this computer before. A room that had shown nothing yet keeps nothing (`Rooms.goOnIn`, `RoomStore.keepUnless`). |
| **The file was deleted.** | The host and the backend, for as long as somebody types on. What was on screen is saved once more (`Room.standDown`). | Refused, its text kept, and its characters kept for the host (`_hand_in_for_later`), whether or not the host is there. | The app closes the tab. If the file is brought back, what was typed around the deletion is in it (`_apply_undelete`). |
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
also breaks the backend in each of its `BREAKS` and checks that it notices
(`test_it_notices`).

### The author's text

1. **A save's text is stored as it was sent, and it waits for nobody else's.**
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
2. **A save is the head only if it names the head, and nothing from outside waits to
   be merged.** Whoever had not seen what the file says would otherwise take out
   what they never saw. It is no failure for its author, and nobody is told of one.
   (One whose text is the head's takes nothing out, and is a version whatever it
   names.)
   **And a page names only a version that it knows to be in its document**
   (`RoomStore.#proof`). Three things prove that: the backend's answer for the
   document, the host's message that the document includes the version, and the
   answer that a save of the page's own became one. To hear of a version proves
   nothing, connected or not. So while two people type, some saves are kept beside
   that would have been the head, and the host's text follows a second later.
   *Tests:* `test_the_head_is_the_newest_that_knew_the_one_before` (`documents.py`),
   `test_nobody_s_save_is_what_the_file_says_while_a_write_waits`
   (`outside_writes.py`),
   `test_two_processes_cannot_both_win_one_version` (`two_writers.py`),
   `connect.save.KeptBeside` (`mutations.ts`), `Room.TypedAtOnce`
   (`room.svelte.ts`), `RoomStore.SavedSoonAfterSomebodyElse`,
   `RoomStore.OnASilentConnection`, `RoomStore.TypedOnTheNewestKnown` and
   `RoomStore.AfterTheServiceSaidSo` (`room-store.ts`).
3. **A snapshot names what was on screen,** a classmate's last word included, and
   nothing else is ever shown for it. It asks what the text on screen came from, and
   never infers it from what the file is at.
   *Tests:* `createSnapshotTaker.NamesTheScreen` and
   `createSnapshotTaker.NamesWhatIsNoDocument` (`snapshot.ts`), and
   `e2e/browser/snapshot-on-screen.mjs`. While a write or a draft of this page's own
   waits: `connect.snapshot.NothingHidden` (`snapshots.ts`). With no connection, or if the page dies:
   `connect.snapshot.WithNoConnection` (`snapshots.ts`). From two tabs:
   `persistenceMechanism.SavesOfTwoTabs` (`indexed.ts`). Before the save arrives:
   `test_a_snapshot_names_what_was_on_screen_before_that_save_arrives`
   (`records.py`), and `createTutorAsker.WithItsSnapshot` (`tutor-question.ts`).

### The document

4. **A document has a name, and characters of two documents never meet.** The name
   is the version it began at, and whoever begins it makes the same characters,
   which are that version's and never those of a write that waits here
   (`Rooms.seedText`). It
   is part of the room's name and of the browser's copy's (`copyName` in
   `collaborator.ts`), and is said in every save. **The backend refuses a save and
   a store of another document** (`_is_of_its_document`; `load_document` and
   `store_document` in `main.py`). That check alone keeps the file from ever
   saying its text twice, whatever a browser does. A browser that learns of
   another document merges nothing: it goes on in the new one, and keeps what it
   had and the file doesn't in the author's history (`Rooms.goOnIn`). Which
   document a file has comes with every version the stream tells of (`applyWrite` in
   `confirmed.ts`).
   *Tests:* `seedOf.SameAsHocuspocus` (`workspace/seed.ts`), `seed.test.ts`
   (the host), `test_everybody_begins_a_document_with_the_same_characters`,
   `test_two_who_begin_a_document_at_once_have_the_same` and
   `test_a_document_ends_with_the_text_and_later_text_begins_another`
   (`documents.py`), `test_a_document_that_ends_takes_nothing_with_it`
   (`protocol.py`), `Room.AnotherDocument` and `Room.AnotherDocumentForAll`
   (`room.svelte.ts`), `persist.AnotherDocument` and
   `persist.HandedOver` (`collaborator.ts`),
   `Rooms.OpenedOnAWaitingWrite`, `Rooms.OpenedAfterOthersBegan` and
   `Rooms.ReopenedWithNoDisk` (`rooms.ts`), `RoomStore.BackAtAnotherDocument`,
   `RoomStore.OverBeforeAnythingIsTyped`,
   `RoomStore.OnAnOldCopy`, `RoomStore.LeftBehind`
   (`room-store.ts`), `applyEvent.WriteInADocument` (`confirmed.ts`).
5. **What a browser hands in is stored with its save, and let go of only once the
   host's stored bytes have it.** One transaction has the text and the update.
   `documents.store` deletes the updates that `absorbed` names and the one write
   that `wrote` names, each by its key, and only together with a state that is
   newer than the one it has. `absorbed` lets no write go, and a key of nothing
   that waits lets nothing go. A document is loaded with its bytes and what
   waits in one statement (`documents.read`), so what is listed is not in the
   bytes.
   *Tests:* `test_a_save_needs_no_host` (`saves.py`),
   `test_what_browsers_brought_waits_until_the_host_says_it_has_it`,
   `test_only_what_is_newer_is_stored` and
   `test_the_host_finds_what_it_was_not_told_of` (`documents.py`),
   `test_what_browsers_brought_after_a_write_does_not_let_it_go`
   (`outside_writes.py`).
6. **The host's text becomes a version only when it has all that was saved and
   written, and that version is nobody's.** `hold_document` makes none while
   anything waits, and `LiveDocuments.#store` stores again at once. **And the host
   comes for every save,** so that one that lacks something doesn't stay the head:
   told or not, it owes that (`owed_since`, flow step 8).
   *Tests:* `test_a_save_that_brings_nothing_is_come_for_though_the_host_never_heard_of_it`,
   `test_what_was_stored_while_people_typed_is_come_for_when_the_host_died_and_they_left`,
   `test_what_was_typed_in_a_deleted_file_is_come_for_once_it_is_back`, `test_what_is_typed_is_a_version_once_it_is_quiet_and_is_nobodys`,
   `test_a_version_the_host_makes_is_a_merge_with_no_author_whoever_it_names`
   (`documents.py`),
   `test_a_page_that_only_heard_of_the_newest_version_takes_nothing_out_of_the_file`
   (`saves.py`), `Room.OverAVersionNotSeen` (`room.svelte.ts`), and "a store
   answered with what came meanwhile takes that in, and only then is there a
   version" (`service.test.ts`).
7. **The host puts no document down that the backend hasn't stored.** A store that
   fails is tried again, after a second and then up to every 30
   (`beforeUnloadDocument` and `#store` in `documents.ts`). As it is stopped it
   stores all of them, for 20 seconds at most, whatever store is under way when
   they end (`finish`), and then names in its log each that it could not. A document it loads with bytes is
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
   (`outside_writes.py`).

   **It is made in the document exactly once,** whoever dies when, and it needs no
   host to be the file's text. The copy that has it is stored before anybody gets
   it (`LiveDocuments.#mergeAll`).
   *Tests:* `test_without_the_host_a_file_people_type_in_is_written_all_the_same`,
   `test_a_write_is_made_once_though_the_host_is_killed_before_anybody_got_it` and
   `test_a_write_whose_storing_never_arrived_is_made_by_the_next_host`
   (`outside_writes.py`); "a write is in the stored document before it is on
   anybody's screen", "a store with a write whose answer is lost is made again, and
   the write is there once" and "two writes in a row are merged in their order,
   each in what the one before left" (`service.test.ts`).
9. **Places in a text are counted in UTF-16 units between the backend and the
   host,** as Yjs and browsers count, and Python doesn't (`_place_in_utf16`). The
   host takes whatever isn't text out of a document before it counts
   (`#tidy` in `documents.ts`), since that takes up a place that the string
   doesn't show.
   *Tests:* `test_edits_are_placed_where_yjs_counts_them` (`outside_writes.py`),
   "a write goes where it was meant in a document that is tidied first"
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
12. **Whatever the document has and the backend hasn't gets saved,** by the host
    while it is there, and by whoever has the file open while it isn't.
    `RoomStore.#known` is what the backend is known to have: what it last said that it
    has, and what a save has brought since, once that has its last answer. The first
    try of a save says nothing if it fails. What the document has beyond that is
    unsaved, whoever typed it, and nothing else decides it. A backend that was put
    back to a backup has less than it said, so nothing is known from the moment a page
    has reason to think so until the backend has said again what it has.
    **There is no second account.** Which of this person's own typing (`#own`) is
    still theirs to save comes from the same: it is with the backend or it isn't. A
    save kept beside the file has brought it there, and the host's version of it is
    nobody's typing. `#known.inFile` is the part that the file was seen to say, or that
    a save which became a version had. It decides only what a save says it was made for.
    A page that goes, or a file that is closed, leaves behind what was typed there and
    isn't known to be with the backend. Of what others typed it leaves only what the
    file is known to lack, and only if the host can't be counted on for it: it lacks
    something itself, or the backend hasn't said what it has, or lacks what it once
    said it has.
    Whoever made an edit saves it, and that alone can leave the file short: a page
    may die with its typing on a classmate's screen and in no save. So each page
    looks two to four seconds after the last change, and less and less often after
    that, up to every 15 to 30 seconds, **until the file says what is on screen**
    (`RoomStore.look`). While the page is connected and the host has all it has, that
    is the host's to do, and the first look leaves it to the host. If the file still
    doesn't say it at the next, 5 to 10 seconds later, the page saves it: nobody
    tells the host that the backend was put back to a backup, and the host makes no
    version of a document in which something is missing. To save what others
    typed, a page has to know what the file says. While it doesn't, it asks for that,
    and saves only what was typed on it. Otherwise a page that only looked on would
    become the author of a text the file has. What the backend refuses is not sent
    again before something more is typed. A page of somebody who may only read saves nothing.
    *Tests:* `RoomStore.Unsaved`, `RoomStore.AskedWithNoEnd`,
    `RoomStore.OutlivesTheService`, `RoomStore.OfOwnSaves`,
    `RoomStore.BackAtAnOwnSave`, `RoomStore.BackAroundASave`,
    `RoomStore.BackAsTheServiceSaysSo`, `RoomStore.BackAtWhatNobodyHeardOf`,
    `RoomStore.LookingOn`, `RoomStore.BroughtBack`,
    `RoomStore.BackUnderTheService`, `RoomStore.BackBeforeAWrite`,
    `RoomStore.WhereSomethingIsMissing`,
    `RoomStore.AfterAFailedTry`, `RoomStore.Refused`, `RoomStore.Alone` and
    `RoomStore.WordsOfThisMachine` (`room-store.ts`), `describe.NotInTheFile`
    (`saved.ts`), `Room.LeftInTheMiddle`,
    `Room.ShutAgainAtOnce`, `Room.ManyType`, `Room.AnotherPagesTyping`,
    `Room.TypedWithNoService`, `Room.AfterTheServerWentBack`, `Room.NoService`,
    `Room.WrittenWhileTwoType`, `Room.SavedOverAWrite`,
    `Room.WrittenBesideAPageAlone` and `Room.HeardAfterAnOutage` (`room.svelte.ts`),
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
    writer read, and is refused unless the file is still at it (`_cas` in
    `service.py`). A program names one that says what it had read, however long ago
    (`madeFrom` of `Workspace.write`), and writes none if the file says something else. A merge that came after is a newer version like any other. One
    made on top of a save that was kept beside is out of date too, and says which version
    that save was typed on.
    *Tests:* `test_two_processes_cannot_both_win_one_version` (`two_writers.py`),
    `test_a_write_over_what_people_have_typed_in_since_is_out_of_date`
    (`outside_writes.py`), `test_a_write_or_a_save_that_goes_on_from_one_kept_beside_is_behind_too`
    (`saves.py`), `connect.ownSaves.AfterASaveBeside` and
    `connect.ownSaves.BesideAWaitingSave` (`workspace.ts`),
    `openFilesOverride.BesideAClassmate` (`override.ts`), `EMFS.OnOneFile` and
    `EMFS.ReplacedUnread` (`emscripten-fs.ts`), `PyodideInstance.WhatTheSecondGoesBy`
    (`instance.ts`), `cppRunnerFor.EndsBesideAClassmate` (`kernels.ts`),
    `filesystem.Unreadable` (`adapters/kernel.ts`), `mergeLines.LosesNothing`
    (`delta.ts`).
18. **Each is applied once, however often it is sent.** `adjudicate` in
    `service.py` looks for its transaction first, among the versions and among the
    saves kept beside.
    *Test:* `test_a_save_sent_again_is_done_once` (`saves.py`).
    **Only what was applied under an id is everybody's. All else is kept by
    the id and who sent it, and read back to them alone.** A version is read
    back by its id, and so is what was refused or kept beside: a snapshot
    names either. Everybody in a workspace hears the ids of versions, and can
    read the ids that a snapshot names, so anybody can send anything under
    any id ([`spent.py`](backend/wsfs/spent.py)).
    - **Applied:** an id that became a version, a name, a place or a deletion
      is that row's for the whole workspace (`spent.find`, over the five
      logs). The request that made it, sent again by whoever sent it, is
      answered as it was. Anything else under it is `ID_TAKEN`.
    - **Not applied:** what was refused or kept beside is stored under its id
      and its sender, always (`refusals.record`), also when the answer is
      `ID_TAKEN` because the id was applied for somebody else. Nobody's
      request writes or changes a row under another person, and nothing that
      anybody sent is dropped. Naming an id, in a snapshot or anywhere,
      reserves nothing. (It did once: a save that was applied, and gone with
      a backup that was put back, was the classmate's whose snapshot had
      named it meanwhile, and its author's text was kept nowhere.)
    - **Read:** always for somebody (`spent.Reader.reads`). Their own first:
      what they sent under the id that was applied, else the first thing they
      had kept under it (`refusals.find_kept`). Then what anybody had applied.
      Never what another person had kept. A snapshot is read as its taker, and
      of somebody else's versions only those that were applied by the time it
      got here: a page learns of another person's version from the server, so
      one applied later is not what its taker saw, and reads as not here.
      So a classmate can neither change nor supply what a snapshot says.
      `/reconstruction` is asked of a snapshot and reads as that snapshot
      is read, with what its taker had kept only when its taker asks.
      `/content?content=` gives the
      file's version first, which is what a page reads the file by, and what
      the caller had kept under the id only where nothing was applied under
      it. A row of the caller's history that was refused or kept beside says
      which row keeps it (`Version.kept`), and is read by that
      (`/content?kept=`): by its id alone it would read as the file's version
      once somebody else's request was applied under the id. The history
      lists it also then (`history._mine`).
    - **What an id says to somebody, it goes on saying.** A save or a draft
      that was kept beside, sent again, is answered as it was and nothing more
      is kept. A request that was refused may be sent again and applied, if
      it says what was kept (`refusals.says_what_was_kept`). One that says
      something else is `ID_TAKEN`, and is kept in a later row.
    - **In the page:** a version under the id of a save that waits to be sent
      may be somebody else's. The stream says whose each change is, and
      `connect` is told whose page it is (`Options.user`), so such a save is
      not taken for stored: it is sent all the same. Answered `ID_TAKEN`, a
      save is in its author's history and not in the file, so it is sent again
      under an id of its own, by the room (`RoomStore`) and by the next visit
      (`recover` in `rescue.ts`). A snapshot or a run that is refused is not
      sent again. The History knows a row by what keeps it, or else by its id
      (`rowOf` in `history.ts`), since two rows may have one id.
    *Tests:* `spent_ids.py`, and `somebody_sends_under_another_s_id` in the
    histories of `protocol.py`. In the page: `RoomStore.IdTaken` and
    `connect.rescue.Again`.
    **Everybody hears of it, though its author got no answer.** A commit can land
    and its answer be lost. When the write is sent again, the streams are given
    the workspace's last change (`_tell_again` in `main.py`), and a stream that
    is behind it reads what it missed from the logs (`follow`).
    *Test:* `test_a_write_whose_commit_got_no_answer_is_told_to_everybody`
    (`saves.py`).
    **Whoever waits for a write is told what became of it in the end,** and not of a
    single try: a program on a page, and the editor's own file system
    (`makeChange`).
    *Tests:* `makeChange.InTheEnd`, `makeChange.Stopped` and
    `makeChange.StoppedBetweenTries` (`adapters/index.ts`),
    `cppRunnerFor.EndsWhileTheBackendIsAway` (`kernels.ts`),
    `EMFS.Puts`, `EMFS.Refused` and `EMFS.Unreadable` (`emscripten-fs.ts`).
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
    When the page opens, the backend may stand at a save that is still in the queue.
    That one and those in front of it have arrived, so they leave the queue
    (`initialize` in `workspace.ts`). If one in front has no answer, a tab that died
    left it and another tab's save came after it: then all of them are sent, in order.
    For that to be true, whoever reads the file is shown the newest save made
    here from the moment it is made (`asShown` in `workspace.ts`).
    *Tests:* `pump.ChainOfTwo`, `pump.WaitsForCreate`, `pump.AcrossTheirs`
    (`writes.ts`), `connect.reconnect.TypedWhileAClassmateStored`,
    `connect.ownSaves.Reopened`, `connect.ownSaves.CutBetween`,
    `connect.ownSaves.OfADeadTab` and
    `connect.ownSaves.BadAfternoons` (`workspace.ts`).
21. **What got no answer is sent again until it gets one.** `retryLater`
    in `writes.ts`. When the connection returns, the queue is presented in as
    many requests as it needs (`presentQueue` in `outbox.ts`): one that is too
    large is refused every time, and the workspace would never open again.
    *Tests:* `toPayload.RetryAlone` (`writes.ts`),
    `connect.ownSaves.MoreThanOneRequestCarries` (`workspace.ts`).
22. **Whatever is in the queue can be read again.** Everything that a row on the
    disk names is on the disk with it: every piece that its text is made of (a whole
    text, and the differences from there to its own: `Entry.basis`), and the write it
    was made after. The tabs of one computer share those rows and don't hear of each
    other's queues, so no tab writes its own view of a row over what is there. Each
    change is one transaction that reads the disk and works from that (`indexed.ts`,
    whose header says this rule too). A row is added only where there is none, with
    whatever it names that another tab has let go of by then; a write put back so is sent
    once more, and answered as it was (rule 18). A row is taken out with the bytes that
    only it named, and those made after it are told, whichever tab wrote them. A sweep
    deletes what no row names (`reclaim.ts`). What a row's text is made of is never
    rewritten, so sending a write changes nothing that is stored. One whose bytes couldn't
    be stored is taken out.
    *Tests:* `persistenceMechanism.HearsLate`, `persistenceMechanism.SavesOfTwoTabs`,
    `persistenceMechanism.ReleasedBytes`, `bytesWhileStoring` and
    `persistenceMechanism.UpgradedRows` (`indexed.ts`), `textOf.LeavingAsDeltas`
    (`outbox.ts`), `pump.ChainBehindTheirs`, `pump.StoreRefuses` and
    `pump.DiskBusyOnTheWayOut` (`writes.ts`), and `Rooms.AfternoonsInTwoTabs`
    (`rooms.ts`), whose pages keep their outbox with the real `indexed.ts`.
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

- **A snapshot can say for good that a version isn't here, though its taker saw
  it.** A snapshot reads somebody else's version only if it was applied by the time
  the snapshot got to the server (rule 18): otherwise a classmate could have
  something applied under an id that the snapshot names for its taker's own save,
  and say what they saw. So after a backup is put back, a snapshot that names a
  classmate's save from before, and arrives before that save is sent again, reads
  that file's text as not here (`unresolved_versions`; the tutor is told that it
  has not arrived). The save itself is applied when its author's page sends it
  again, and their own snapshots read it.
- **The head can lack a classmate's words for about a second** (step 8 above): from
  the save of a page that hadn't got them until the host's next quiet store, or a
  newer save that has them. While people type on, there is no quiet store.
- **While the host is away, others' typing comes with a question for the whole
  document.** Each page that has the file open asks the backend for it a few seconds
  after it hears of a version it hasn't got, and once for all it heard of meanwhile
  (`RoomStore.#follow`): while people type, every two to four seconds, and
  less and less often, down to every 15 to 30, while the answers bring nothing. Twelve people in
  one file are about three such questions a second, each with all of the document.
- **What a page left behind is saved by somebody else only if they can see that the
  file lacks it.** A page that has it on screen, and whose own person typed none of
  it, reads the file's version first. While that can't be read (it is damaged, say, or
  the backend is away), it saves nothing (`RoomStore.look`). When it does save, its
  person is the author, since it is what their page showed, and the version says
  `rescue`. Nobody knows whose typing it was.
- **Somebody who may only read can be left with a line that the file lacks.** A host
  that is killed within a second of receiving something may have passed it on and
  not stored it, and a backup that is put back may lack what the reader has.
  Everybody who may write brings such a line back. If none of them has it, or none
  has the file open, it stays on the reader's screen: what a reader's page sends is not
  taken in (`has_what_the_host_took_with_it` in `protocol.py`).
- **A write whose version is damaged isn't made in the document** (410, above). It is
  in the file's history alone.
- **Two characters can't be stored** (rule 1): U+0000 and half of a surrogate
  pair are `�` in a stored save. The screen and the save differ by that.
- **A host killed in the middle of a store.** If the next process has loaded the
  document before that store lands, it is refused (412, above). What pages had sent the
  first by the websocket since the store before is with those pages alone then. A page
  that is still open brings its part back, and so does a save. What neither has is gone
  from the document.
- **A line that somebody is typing in as a program writes the same line** may be
  there twice, once as each has it (rule 8).
- **A program that replaces or deletes a file it never read** does so, whatever is there.
  `open(path, "w")`, `os.truncate`, `os.replace` over it and `os.remove` ask nothing, as
  on any computer. What a classmate had saved there is in the file's History, and a
  deleted file can be brought back.
- **A program that adds to a file knows all of it from then on.** If it reads a file,
  somebody types there, and it then opens it with `"a"` and later with `"w"`, to write
  what it made from the first reading, their line is taken out: the file was loaded
  for the `"a"`, though the program didn't look at it. It is in the History.
- **A program that writes a file again and again without reading it** gets a
  `PermissionError` from the moment somebody else changes the file, if it isn't open in
  a tab on that page. Each text it writes after that is in the file's History alone.
- **A Python program can't map a file into memory.** `mmap.mmap` of a file in the
  workspace raises `OSError`, and the file is as it was.
- **A long file isn't sent in a request that outlives its page.** Browsers take
  64 KB of those from a page, and a save has the whole text and an update. One of
  60,000 bytes or more is sent the ordinary way as the page goes
  (`fitsKeepalive` in `rescue.ts`), and otherwise by the next visit from that
  computer.
- **There is no size limit on editing a text file together,** and a very large one
  costs something. The host has the whole document in memory while it is open. It
  sends all of it to the backend at each store, at least every five seconds while
  people type, and each save sends the whole text. The document's record of what
  was typed and deleted is never trimmed. The one limit is that of any text file:
  a request carries 64 MB (`isTooLong` in `mutations.ts`).
- **An update has every deletion there ever was in its document,** as Yjs writes
  one, so a file that was edited in many thousands of places has large ones. One
  longer than 16 Mi characters of base64, about 12 MB, is refused (`LONGEST_UPDATE`
  in `service.py`). The page knows that (`MOST_UPDATE` in `mutations.ts`): it doesn't
  send such a save, and says "Not saved" and why. While the host is there, the file
  has it from the host.
- **A backend that is set back to a backup in which the file is at the same version**
  says nothing that a page could notice. What saves kept beside the file had brought
  since, and the host hadn't made a version of, is missing there until the host or
  another save brings it, or the file is opened again.
- **A backup that is put back lacks the histories since,** too. What went to somebody's
  history after it was made, and has left their screen, is gone with them. So is what
  only a page showed that was closed before it heard of the backup, and what is on the
  screens of readers alone: they save nothing.
- **A backup made while a write from outside waits,** put back, has the write waiting
  again. The host makes it in the document a second time, and a page that is open
  brings the first, so the file has the write's words twice. A write waits for about
  a second while the host is there.
- **A program's write made from a save that was kept beside the file** names the version
  that save was typed on (rule 17). If a backup puts the file back at just that version
  before the write has its answer, the write is taken, and what the save had typed is in
  the file twice: in the write's text, and as the characters that a page brings.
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
   open: loaded, stored, tried again, and given what was written from outside.
   Nothing here decides what a file says or who may type.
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
5. **[`host.py`](backend/wsfs/host.py)** is all it tells the host, after a commit and
   with nobody waiting: come for something (`pull`), and put somebody out
   (`close`). It also signs what lets a browser into a room.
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
3. What did the toolbar say? What it says is worked out in
   [`saved.ts`](frontend/src/lib/workspace/saved.ts), and shown by `SyncState.svelte`:

   | It says | What was true |
   |---|---|
   | Synced | The backend had answered for everything on screen, or the host had it, which gives it to the backend within seconds. |
   | Saving | Something on screen was not known to have reached either, for less than five seconds. |
   | Not saved yet | The same, for longer. The page goes on trying by itself. |
   | Not saved | The backend refused what is on screen, or it was more than one save can carry. Nothing sends it again before something more is typed. |
   | Saved, not live | Everything on screen had reached the backend, and nothing on it was known to be missing from the file. The host had been out of reach for five seconds, so others see it late. |
   | Syncing | The file was just opened. Its document wasn't here yet, and nobody could type. |
   | Catching up | The page was asking the backend for what it missed. Or, for somebody who may only read, something on screen wasn't known to be in the file, for less than five seconds. |
   | Not all in the file | They may only read, and see something that is not known to be in the file, for five seconds or with the host out of reach. |
   | Not syncing | The file was deleted, or bytes were written over it. What is typed is kept in its history. |
4. Was a second tab, a second computer or a second person in the file? Did the
   tutor or a program write it?
5. Is the tab, or that browser on that computer, still there? **If so, don't let
   them clear its data.** It may have the only copy. Have them open the file
   there again, with a network.

**Then look at the file's versions.** Saving never changes or removes one, so
most questions end here. The file's History shows them, with the reader's own
drafts, refused writes and saves kept beside the file among them. For everybody's:

```sql
-- `timestamp` is when the server stored it; `made`, read from the id, is when
-- the browser made it, or the backend for what the server wrote or the host merged.
-- `origin` is what it was made for. A `merge` has no `user_id`.
SELECT id, position, user_id, origin, timestamp, size,
       to_timestamp(('x' || left(replace(id::text, '-', ''), 12))::bit(48)::bigint / 1000.0) AS made
  FROM wsfs_text_content
 WHERE entry_id = '<file>' ORDER BY position;
SELECT transaction, user_id, origin, timestamp, size, reason, presented_version
  FROM wsfs_refused_text_content
 WHERE entry_id = '<file>' ORDER BY timestamp;
-- Its document, and what the host hasn't said it has: what browsers brought
-- (`update`), and what was written from outside (`write`, from `base` to `after`).
-- `owed_since`: since when the host has owed it a look, also with nothing waiting.
-- `loader`: the host that loaded it last, which alone may store it.
SELECT name, revision, length(state), owed_since, loader FROM wsfs_documents WHERE entry_id = '<file>';
SELECT id, name, kind, user_id, created, length(update), base, after FROM wsfs_document_updates
 WHERE entry_id = '<file>' ORDER BY id;
```

A `reason` of "somebody else had changed the file" is a save kept beside it, and
"the client had not shared this" is a draft. To read any of them, ask for it by its
transaction: `GET /wsfs/workspaces/<id>/entries/<file>/content?content=<transaction>`.

| What you find | What it means | Look at |
|---|---|---|
| A version has the missing text and a later one doesn't | Somebody or something took it out, and the later version's `user_id`, `origin` and time say who, and why it was made. Restore the earlier version. | Who made the later one. A save takes out what its author's page deleted, or what somebody else's did before. |
| The same, in a whiteboard, notebook or other JSON file, and it is a whole item | Its author removed it, or a browser settling the text took it with something else that was removed. | Rules 14 and 15 |
| No version has it, a save kept beside does | Two people typed at once, and what both make never became a version. | Whether something waits in `wsfs_document_updates`, or the document has an `owed_since`: then the host hasn't come for it, or can't be reached. Its log says. |
| No version has it, a refused row does | A program's write came after another; or a save was refused, because its author may only read or the file was deleted. | The row's `reason` |
| Only a draft has it | The file was deleted, or bytes were written over it, or it got another document, as somebody typed. The person's History of the file has it. | `Room.standDown`, `Rooms.goOnIn` |
| Nothing on the server has it | It never left the browser | That browser's outbox and its copy of the document |
| Nothing is missing, and the letters of two lines are mixed | Two people typed at one spot and carried each other's carets along | `placesOf`, which keeps a caret by the letter on its left. One line cut in two by another is the case that is left ([COLLABORATION.md](COLLABORATION.md)): somebody pressed Enter at its end while it was being typed. |
| Nothing is missing, one line is in two or three pieces, and the pieces are far apart | A browser took a long stretch of the text out and put it back, while somebody typed in it. In the document, one client has a block of old lines as its first insertion. | Rule 13 |
| It is there twice, from one version to the next | If that version is a `merge` right after one of `tutor`, `program`, `write` or `restore`, the writer wrote the line that somebody was typing in: rule 8. If not, two sets of characters met: rule 4. | Whether the document's name is a version of this file, and what that version said |
| The version is right, its `origin` is `tutor`, `program`, `write` or `restore`, and no open editor shows it | The host hasn't merged it yet | A `write` in `wsfs_document_updates`, and the host's log |
| The version is right and the screen isn't | That browser hasn't heard of it, or has more that nobody saved | Open the file again: the first is put right as it opens, the second is saved. |

**Then the logs.** The backend's (`backend/backend_logs`, or
`./backend/cli/prod-compose.sh logs app`):

| The line says | It means |
|---|---|
| `the documents' host will come for this later: …` | A `pull` didn't reach the host. The host asks by itself within half a minute of being back. |
| `the documents' host was not told to close a room: …` | Somebody whose access changed is still in a room. It is tried three times more, and their token runs out within ten minutes. |
| `entry …: what its document says can't be made a version: …` | The file's newest version can't be read back. Something in the database is damaged: look for what else is. |

The host's (`./backend/cli/prod-compose.sh logs hocuspocus`):

| The line says | It means |
|---|---|
| `backend: PUT …` | A store failed. It is tried again. `GET /health` says how many documents are `unstored`, and for how long the oldest has been. |
| `backend: POST merge…` | The backend couldn't say where a write from outside goes. It waits, and is tried again within half a minute. |
| `…: write … can't be read by the backend, and is let go` | A version is damaged. The write is in the file's history, and not in its document. |
| `…: update … can't be read, and is left out` | Bytes that are no Yjs update. The text saved with them is kept. |
| `…: the file has another document, or is no text any more` | Everybody in that room was put out, and goes on in the other document. |
| `…: the backend won't hand over its document (404: …)` | The backend refused to give the host a file's document, with the reason it gave. Said once per file. If `alert.sh` says files wait for the host, this is one of them, and the backend's log has more under the file's id (`entry …: its document can't begin: …` is a file whose starting text is damaged). |
| `…: an update in it rests on characters that are missing, as this process first saw now …` | DEPLOY.md, "When something is wrong". The time is when this run of the host saw it, not when it began. |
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

- **Making a write's edits in the open document first,** and storing it after. If the
  host died in between, a browser would bring the characters back, the write would
  still wait, and it would be there twice.
- **Telling the backend `quiet` while somebody types.** Each store would be a
  version.
- **Forgetting an update once it is in the document.** It is let go of when a
  store that has it is taken.
- **Running a second one.**

**On the backend**

- **Storing the merged text as somebody's save,** since it says more. The save is
  what they saw, and a snapshot names it.
- **Asking the host for something while a request is answered.** Files are written
  while it is away.
- **Letting a save be the head while a write waits,** since it names the newest
  version. Its page may have the old text (`_apply_save`).
- **Naming somebody as the author of a merge.** Nobody saw it.
- **Naming another version in a snapshot** because the one it names hasn't come. It
  may come yet, and the other is not what was on screen.
- **Reading a document here,** to spare the host the work. There would be two
  programs that merge, and they would have to agree about every byte.
- **Refusing a save that is out of date.** Its author did nothing wrong, and their
  characters are in the document already.
- **Making a version of the host's text while something waits.** It would take out
  what was just saved or written.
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
- **Naming the newest version that a page has heard of** in a save, since the page is
  connected and will have it in a moment. In that moment the save takes out of the
  file what somebody else just wrote, in the name of somebody who never saw it.
- **Beginning a document with what this browser shows,** since that is nearly always
  the version it is named after.
- **Leaving out a save because its text was saved before,** or because the host
  has the characters. A snapshot may be about to name it.
- **Binding the editor before there is a document,** to show it sooner. The
  binding makes the editor say what the document says, which is nothing yet. The
  editor is on screen already, on the file's text, to be read.
- **Merging a write from outside into the document here,** since the browser has
  both versions. Every browser would do it, each with its own characters. (What a
  program on this page writes is this page's alone, and comes from nowhere else.)
- **Having a program's write name the newest version,** so that it isn't refused. It
  would take out what somebody wrote since the program read the file, and say that
  the program had seen it.
- **Answering a program that a file isn't there** because its text couldn't be fetched.
- **Taking what somebody else typed for something the backend has,** while the host
  is away. It would be lost with a classmate's page that died.
- **Dropping a write from the outbox when it is answered.** It stays until the
  stream brings it, or the page would show the file without it for a moment. The
  write behind it is also stored as a difference from it. (What is kept beside, a
  draft and a refusal do go at once: no event follows them.)
- **Writing a row of the outbox as this tab has it over one that is on the disk,** or
  storing bytes and the row that names them one after the other. Another tab may have
  taken out what that row depends on, and be closed before anybody puts it right
  (rule 22).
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
