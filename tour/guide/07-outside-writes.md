# The tutor writes, or a program does
<!-- nav: Writes from outside -->

An editor knows the characters it types. The tutor doesn't, and neither does a Python program, an upload, or the button that restores an old version. Each has a whole new text and nothing else. Yet people may be typing in that file at this moment, and the text has to get into their document without removing what they typed, and **exactly once**.

The order is always the same: **stored by wsfs first, merged after**. The write is what the file says as soon as wsfs has it, whether the host is there or not. Making the same change in the document is the host's job, and it may do it a second later, or tomorrow.

| Who writes | How it gets there | Origin |
| --- | --- | --- |
| the tutor, to its notes | `wsfs.revise(…)`, in the backend | `tutor` |
| settings, starter files, copies | `wsfs.place(…)`, in the backend | `program` |
| a student's program, to a file that isn't open | `workspace.write(…)`, from the browser | `write` |
| a restore | `workspace.restore(…)`, from the browser | `restore` |
| a student's program, to a file that **is** open here | into this page's document, like typing | `write` |

The last row is the exception. A page that has the file open doesn't need the host to change the document, since it has the document. `override.put` works out what the program changed and makes just that change in the shared text, beside what was typed since the program read it. It's saved as the page's own save:

```snippet
file: frontend/src/lib/workspace/override.ts
from: // What was typed since the program read the file
to: return true;
mark: mergeLines(
mark: sharedText?.store("write")
```

In every other case the text goes to wsfs.

## Stored first

```snippet
file: backend/wsfs/service.py
from: """The writer's text becomes a version, as they sent it
to: MOST_EDITS = 10_000
mark: documents.wait_for_merge(
mark: submission.told.pulls.add(room)
mark: documents.end(session, node.id)
```

In one transaction: the version, as the writer sent it, and a row that says what the document has yet to be given. The row is small. It names two versions, the one that was written over (`base`) and the one that was made (`after`), and their texts are in the log already.

`documents.end` is the other case. Bytes written over a text end its document, and nothing can be merged into a picture.

From now until the host has merged, two things are true, and both follow from that row existing:

- **Nobody's save becomes what the file says.** `_apply_save` looks for such a row (`is_waited_for`) and keeps saves beside the file. A page that hasn't got the write's words would take them out.
- **The host is owed a visit.** `list_waiting` answers this document until the row is gone. The `pull` that wsfs sends at once only saves time.

## Where does the change go?

The host has the document as it is by now, with typing in it that the writer never saw. It sends the backend that text and the two version ids, and asks what to change. The backend compares, since it has the versions and the host has no history:

```snippet
file: backend/routes/internal_documents.py
from: """What a waiting write changes in the document as it is now.
to: try:
```

The rule for the comparison is in `merge.py`, and it is worth knowing before a student asks about it:

```snippet
file: backend/wsfs/merge.py
from: # NOTHING TYPED IS EVER REMOVED, AND NO LINE IS MADE OF TWO PEOPLE'S.
to: # `__tests__/merge.py` checks all of it
```

So when a program replaces a line that somebody is typing in, both lines are in the file afterwards. That is a choice: a line too many can be deleted, and a lost one can't be guessed.

## Exactly once

Now the part that took the most care. The host makes the change in **a copy** of the document. It stores the copy, together with the word that lets the write go. Only when that is answered does it change the document that people have open:

```snippet
file: hocuspocus/src/documents.ts
from: async #mergeAll(document: Document, kept: Kept): Promise<void> {
to: async #pull(room: string)
mark: const edits = await this.#backend.merge(
mark: else copy.transact(
mark: kept.making = { key, copy };
mark: await document.saveMutex.runExclusive(() => this.#store(document));
```

On the backend, `documents.store` replaces the state and deletes the row in the same transaction. So there are only two states in the world: *the row is there, and the stored document lacks the write*, or *the row is gone, and the stored document has it*. Consider each moment at which the host could die:

| The host dies… | What is stored | What the next host does |
| --- | --- | --- |
| before it asks where the change goes | the row | merges it |
| after it made the change in the copy | the row | merges it: the copy was nobody's |
| with the store on its way, which arrives | the state with the write, no row | loads it, and there is nothing to merge |
| with the store on its way, which doesn't | the row | merges it |
| after the answer, before anybody's screen has it | the state with the write | loads it, and the pages get it as they join |

If the copy were shown first and stored after, the second row would be a disaster. Pages would have the words, bring them to the next host, and that one would merge the write again with characters of its own.

### The store that arrives too late

One case is not in the table. The host dies with a store on its way, and that store is slow. Meanwhile the next host loads the document, finds the row, and begins to merge. *Then* the dead host's store arrives. It looks fine: it is a newer revision than what is stored. Taken, the write would be in the state, and a moment later merged again by the second host.

So a store must come from **the last host that loaded the document**. Each loading has a name of its own, the `loader`. It is written on the row before the document is handed over, and compared before a store is looked at:

```snippet
file: backend/wsfs/documents.py
from: async def claim(session: AsyncSession, entry: UUID, name: UUID, loader: UUID) -> None:
to: async def find_oldest_write(
mark: WHY ONLY THE LAST THAT LOADED.
mark: .values(loader=loader)
mark: return held.scalar_one_or_none() == loader
```

```snippet
file: backend/wsfs/main.py
from: held = await documents.find_name(submission.session, entry_id)
to: outcome = await service.hold_document(
mark: raise NotTheLoader
```

This is called **fencing**. A host that is refused so (412) and is alive loads the document again, under its name, and stores again. One that is dead can't.

A host asks for a document's waiting rows in the course of its work too, and that question must *not* claim. Otherwise a dead host's late question could take the document from the living one. So the same route without `loader` only reads.

### Named by key, never by order

What waits is let go by its `key`, an id that is never used twice. The host remembers the keys of the last thousand writes it made in each open document. If the backend lists one of those again, because the list is an old one or the database was put back, the host names it once more and doesn't merge it again:

```snippet
file: hocuspocus/src/documents.ts
from: let taken = 0;
to: try {
mark: if (kept.made.has(key)) kept.relisted.add(key);
```

And that is the limit of the promise. A write that waits again after a database was restored, in a document that the host no longer has open or in a new host, **is made twice**. [Known limits](#limits) has it.

## Then the file says what everybody typed

The merged document may say something that no version says yet: the write, and what was typed beside it. So once nobody types, the host stores quietly and that becomes a `merge` version with no author ([A save](#a-save)). Pages hear `includes`, their proof moves on, and their saves are applied again.

A write in a file that nobody has open goes the same road. If the file has a document at all, somebody typed in it once, and their browser may still hold a copy. The host loads the document, merges, stores, and puts it down.

## A program that is behind

A student's program reads `scores.json`, works for ten seconds, and writes it. A classmate saved the file in between. The write is made **on what the program saw**, so wsfs refuses it: "scores.json was not saved: somebody else had changed it." The text is in the file's History. Each write comes with the text the program was given, for exactly this:

```snippet
file: frontend/src/lib/wsfs/adapters/kernel.ts
from: * A WRITE IS MADE ON WHAT THE PROGRAM HAD READ, never on what the file is at by then.
to: * WHETHER THERE IS A FILE IS KNOWN FROM THE TREE ALONE.
```

The tutor can't be behind. It reads and writes in one turn of the workspace's queue (`wsfs.revise`), so nobody gets in between.

## What proves it

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/wsfs/__tests__/outside_writes.py
DEV_ID=tour ./backend/cli/quicktest.sh backend/wsfs/__tests__/merge.py      # thousands of made-up edits against the rules above
cd hocuspocus && npm ci && npm test
DEV_ID=tour ONLY=up,killed node e2e/browser/outside-writes.mjs             # the host killed 0 to 800 ms after a write, five times
```

The tests have names that read as the claims do:

```snippet
file: backend/wsfs/__tests__/outside_writes.py
from: async def test_a_write_is_made_once_though_the_host_is_killed_before_anybody_got_it(
to: async def test_what_was_saved_and_the_host_has_not_come_for_is_in_it_too(
```
