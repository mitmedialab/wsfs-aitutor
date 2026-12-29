# The life of a save
<!-- nav: A save -->

A save says: *this is what was on my screen, I was typing on version X of the file, and here are the characters behind it.* The backend keeps the text to the letter, whatever anybody else did meanwhile. What it decides is whether that text is now what the file says.

The chapter goes in order: who sends a save and when, what is in it, how the backend judges it, what the page learns back, and how the page comes to know which version it is typing on. That last one is the subtle part, and the one that a mistake would lose somebody's words by.

## Who sends it, and when

Three things make a page save.

**A pause.** Half a second after the last key, and at least every two seconds while typing goes on:

```snippet
file: frontend/src/lib/workspace/open-file.svelte.ts
from: * Typing is stored once it has been quiet for half a second
lines: 7
```

```snippet
file: frontend/src/lib/workspace/open-file.svelte.ts
from: reportWrite() {
to: /** Saves what was typed
```

**A moment that matters.** Somebody runs the file, asks the tutor, closes the tab or hides the page. The save says which in its `origin`. [What was on screen](#snapshots) is about the first two.

**A look.** The room itself looks, some seconds after the last change, whether everything in its document has reached the backend and the file. If the host is there, the first look leaves it to the host. If not, or at the second look, it saves. This is how words get saved that their author's page never did, because it died:

```snippet
file: frontend/src/lib/workspace/room-store.ts
from: * See to it that the server has what this document has
to: get #stored(): Y.Snapshot {
mark: const isLeftToIt = room.hasAll && !this.#isLeftToIt;
mark: this.send(this.#madeFor("typing"))
```

If nothing in such a save was typed on this page, its origin is `rescue`, not `typing` (`#madeFor`). History would otherwise show a student as the author of a classmate's words.

## What it carries

```snippet
file: frontend/src/lib/workspace/room-store.ts
from: #typed(origin: contract.StatedOrigin): Typed {
to: /** What `Room.send` does. */
mark: text: room.text.toString(),
mark: since: isOnLast ? last.transaction : (this.#proof ?? room.document!),
mark: update: this.#beyond() ?? NOTHING,
```

- **`text`** is the screen, whole.
- **`document`** is the name of the Yjs document it was typed in.
- **`since`** goes on the wire as `content_version`: the newest version of which this page has every character. Not the newest version it has *heard of*. The difference is the subject of the last section.
- **`update`** is every character in this document that the backend isn't known to have, whoever typed it.

The last one is what makes the host optional. The backend stores those characters in the same transaction as the text, and the host takes them in when it can. If they reached the host by the websocket too, nothing happens twice: they are the same characters, with the same names.

## How the backend judges it

[Saving](#saving) followed the request as far as `_APPLICATION`. This is the function it arrives at. Read the body before the explanation, it is short:

```snippet
file: backend/wsfs/service.py
from: is_behind = request.content_version != node.content_version
to: LONGEST_UPDATE = 16 * 2**20
mark: is_waited_for = await documents.find_oldest_write(session, node.id) is not None
mark: if not is_waited_for and standing is not None and (not is_behind or request.content == standing):
mark: outcome = await _keep_beside(submission, request, Refusal.NOT_SEEN)
mark: await documents.hand_in(session, node.id, request.document, update, submission.user)
mark: await documents.owe(session, node.id)
```

There are three ways out.

| Outcome | When | Answer | What the file says |
| --- | --- | --- | --- |
| **Applied** | it names the newest version, or says the same text as that; and no write from outside waits | `{"rejected": false}` | this text |
| **Kept beside** | somebody else's version came first, or a write waits for the host | `{"rejected": false, "draft": true}` | what it said before |
| **Refused** | there is nothing it could be a version of: deleted, bytes, another document, read-only | `{"rejected": true, "reason": …}`, status 409 | what it said before |

**Applied, although it names an older version.** Ada types alone and stops. The host hears the same characters and may store them first, which makes a `merge` version with no author. Her own save arrives a moment later and names the version before that. Its text is the file's, to the letter, so it is applied: a second version with the same text, and with her name on it. Without that rule, somebody who works alone would find most of their history kept beside the file.

**Kept beside** is not an error, and nobody is told of one. The text is stored under its own id and can be read back for good. Its characters are handed to the host like any other's, so the *words* get into the file. What doesn't become the file is the *text*, because it lacks what somebody else typed.

**While a write waits, every save is kept beside,** even one that names the newest version. The page may have heard that `settings.json` changed and not have the new words yet. Its save would put the old text back. [A write from outside](#outside-writes) shows how that ends.

Before any of this, one question comes first: is this save of the document that the file has?

```snippet
file: backend/wsfs/service.py
from: async def _is_of_its_document(
to: return name == request.document
```

If not, it is refused with `OTHER_DOCUMENT` and its text is kept. Characters of two documents must never meet, or everything would be in the file twice.

## Then the host says what both make

Every save, applied or not, ends in two lines: the host **owes** the document a look, and it is told to come. When the host next stores, with nobody typing and nothing waiting, its text is judged by another rule:

```snippet
file: backend/wsfs/service.py
from: if not await documents.store(
to: async def _content_row(
mark: if not quiet:
mark: if node.deleted or await documents.is_any_waiting(session, entry_id):
mark: if text == line_feeds(standing):
mark: user_id=None,
mark: origin=Origin.MERGE,
```

**The host need not have seen the newest version,** as a person must. It answers for the characters it was handed, and the backend knows which those were. So the check is not "did you see the head" but "is there anything here that you haven't taken in" (`is_any_waiting`). If there is, the state is stored and no version is made, because the text would lack something a person has already saved.

The version that comes of it has no author. Nobody's screen said it when it was made.

If the file says this text already, nothing is made. That is the usual case for one person typing alone whose own save arrived first.

## What the page learns back

The answer comes through the outbox to the room:

```snippet
file: frontend/src/lib/workspace/room-store.ts
from: #hearAnswer(sent: Sent, answer: contract.Response): void {
to: /** The room is being put down
mark: this.#known = { stored: together(this.#stored, sent.had)
mark: if (sent.proofs === this.#proofs) this.#proof = sent.transaction;
mark: this.#countNothingAsStored();
```

An answer that isn't a refusal says two things. The backend has all of what this document had when it was sent (`#known.stored`). And, if it was applied, the version it made is in this document (`#proof`): this page wrote it.

One that was kept beside for no reason the page can see is suspicious. The page took itself to be on the newest version, and it isn't live, and it has heard of nothing newer. The likeliest reason is that the database was put back to a backup. So the page counts nothing as stored and asks ([When things go wrong](#failures)).

## Which version am I typing on?

Here is the mistake this is built to prevent. Ben saves, and the file is at version 7. The workspace's stream tells Ada's page so at once. Ben's characters come by another road, the websocket, and may be a moment later. If Ada's next save said "typed on 7", the backend would believe it, and her text would replace Ben's words.

So **hearing of a version proves nothing.** `RoomStore` keeps the two apart: `#at` is what it heard, `#proof` is what it can vouch for. Three things can move the proof, and each comes from somebody who can tell:

1. The backend handed over the document itself, and said which version it includes (`hasStored`).
2. One of this page's own saves was applied (`#hearAnswer`, above).
3. The host says so.

```snippet
file: frontend/src/lib/workspace/room-store.ts
from: /** Hocuspocus says that all it has sent to here includes
to: /** Every version that this page heard the file was at. */
mark: if (version === this.#proof) return;
```

The third is the ordinary one when people type together. The host's word is a small message on the same websocket as the characters, and **after** them. Hocuspocus holds updates back for a moment to send several together, and a message like this one it does not, so they are flushed first:

```snippet
file: hocuspocus/src/documents.ts
from: * SAY WHICH VERSION OF THE FILE A DOCUMENT HAS, AFTER THE CHARACTERS OF IT
to: /**
mark: document.flush();
```

How does the host know? It can't: it knows characters, not versions. The backend works it out, and gives it with every answer. A document that has everything stored and everything waiting includes the file's newest version, unless a write from outside waits. Then it includes the one before that write:

```snippet
file: backend/wsfs/documents.py
from: _INCLUDED_WITH_IT = case(
to: _WAITING_WITH_IT = (
```

The comment under it is the argument for the whole scheme, and worth reading twice. It holds only because a save hands in *every* character its document has beyond what the backend is known to have, other people's too.

Until the proof catches up, the room keeps asking, once in some seconds (`#follow`), and its saves name the older version. They are kept beside the file, and nobody's words are lost. That is also exactly how two people see each other's typing while the host is away.

## What proves it

The rules above are types beside the code. Each builds a small world with two or three pages, a host and a backend, makes one thing go wrong, and says what must be true in the end. Two to begin with:

```snippet
file: frontend/src/lib/workspace/room.svelte.ts
from: export type OverAVersionNotSeen = Expect<
to: >;
```

```snippet
file: frontend/src/lib/workspace/room.svelte.ts
from: export type TypedAtOnce = Expect<
to: >;
```

```run
cd frontend && npx vitest run src/lib/workspace/room.svelte.ts src/lib/workspace/room-store.ts
DEV_ID=tour ./backend/cli/quicktest.sh backend/wsfs/__tests__/saves.py
DEV_ID=tour ./backend/cli/quicktest.sh backend/wsfs/__tests__/documents.py
DEV_ID=tour node e2e/browser/page-knows.mjs    # a real page, and which version it says it has when messages come late
```
