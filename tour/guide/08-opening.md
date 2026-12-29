# Opening a file
<!-- nav: Opening a file -->

Click `stats.py` and an editor appears, usually at once. Four things had to be settled first: which version the file is at, which **document** it has, whether this computer has words of it that nobody else has, and that what is shown and what is typed are of one and the same document. Getting the last one wrong is the classic failure of collaborative editors: the whole text there twice.

## Which document?

A file that nobody has typed in has no document. It *will* have one, named for the version the file is at, and beginning as that version's text. Whoever types first makes it so, and needs nobody's permission. That works because **everybody who begins a document makes the same characters**, under the same names. The host does it like this:

```snippet
file: hocuspocus/src/seed.ts
from: export const buildSeed =
to: };
mark: doc.clientID
```

And the browser like this:

```snippet
file: frontend/src/lib/workspace/seed.ts
from: const clientOf = (name: string) =>
to: // ── tests
mark: doc.clientID
```

Yjs names a character by its author's client id and a count. Take the client id from the document's name, insert the text in one go, and the same text gives the same names on every machine. Two copies made apart merge into one text, and not one after the other. If you change one of these functions you must change the other. A test on each side holds the same bytes.

Which name it is, the browser asks its picture of the workspace, where the server told it. It never asks its own disk, whose copy may be of a document that is over:

```snippet
file: frontend/src/lib/workspace/rooms.ts
from: * Which document this file has, as far as this browser knows
to: /** The room open for this entry
mark: return file?.document ?? file?.content_version ?? undefined;
```

## Into the editor

```snippet
file: frontend/src/lib/workspace/room.svelte.ts
from: async #open(): Promise<void> {
to: * What this machine has of the documents that the file had before
mark: await this.#keepAs(known);
mark: seedOf(known, seed)
mark: if (this.#saysWhatTheFileDoes()) this.#letIn();
mark: await this.catchUp();
```

In words:

1. Take this computer's copy of that document, if there is one. It may hold words that were typed offline and never sent.
2. If there is no copy, begin the document from the file's text, if that is in hand.
3. If the result says what the file says, let the person in now. If it says something else, wait a second and a half for the backend, and then let them in anyway.
4. Ask the backend for the document, in every case, and merge what it has.

**Until there is a document, nobody can type.** The editor shows the file's text and is read-only. An editor bound to an empty document would show an empty file, and what is typed there would be typed in the wrong place. `Room.ready` is that switch, and its comment says so.

`#letIn` also joins the room, so the host brings the rest: what others are typing now.

## What the backend answers

```snippet
file: backend/wsfs/main.py
from: """A file's document as it is stored, with what browsers brought that waits
to: updates=[*filter(None, [document.state])
mark: version=document.includes or file.version,
```

The state the host stored last, the characters that browsers handed in since, and the version that all this adds up to. That version is the page's first **proof** ([A save](#a-save)). A write from outside that still waits is left out, since only the host can make that of the document, and `version` is then the one before it.

All of it is read in **one SQL statement**, which sees one moment. Read in two, a store between them could give a state without the characters that it had just let go of:

```snippet
file: backend/wsfs/documents.py
from: # In ONE statement, which sees one moment
to: async def find_included(
```

When the host loads a document it asks the same question by its own route, claims it with a `loader`, and takes in the writes that wait as well ([Writes from outside](#outside-writes)):

```snippet
file: hocuspocus/src/documents.ts
from: async #load(document: Document): Promise<void> {
to: const kept: Kept = {
mark: const loader = randomUUID();
mark: buildSeed(room.name, seed ?? "")
```

A file that holds bytes, or none that is there, has no document: `open_document` says so with `NotText`, a 404. The page then reads the file itself and shows what it has become.

## If the file has another document by now

Bytes were written over the text, and then text again. Or a database was put back to before this document began. Then the page has the wrong document open, and must not merge the two. The room is over. A new one takes its place, and nobody types in between, because all of it happens in one step:

```snippet
file: frontend/src/lib/workspace/rooms.ts
from: * The file has another document than `room` is of
to: * Put this file's room down
mark: void room.dispose(next);
```

What the old one said, if it is something else than the file says now, is kept in its author's History first (`RoomStore.keepUnless`). So is what *this computer* has of earlier documents, from a tab that is gone (`Room.#keepFormers`).

## What proves it

```run
cd frontend && npx vitest run src/lib/workspace/seed.ts src/lib/workspace/rooms.ts src/lib/workspace/room.svelte.ts
cd hocuspocus && npm ci && node --test test/seed.test.ts
DEV_ID=tour ./backend/cli/quicktest.sh backend/wsfs/__tests__/documents.py -k "document_the_host_never_heard_of or one_moment or without_the_host"
DEV_ID=tour node e2e/browser/typed-at-once.mjs   # typing the moment a file opens, before anybody has answered
```
