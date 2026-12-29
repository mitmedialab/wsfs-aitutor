# History: what a file has said, and to whom it belongs
<!-- nav: History -->

```video
name: student-restores-a-version
poster: 21
caption: A student deletes a file's body by mistake, opens the file's history, views the version the lab started with, and restores it.
```

Try it with `tour/demo.sh state student`. Open `stats.py`, change it, then press the history button in the file's bar.

History answers one question: *what did this file say before, and can I have it back?* With several writers and a merging host, a second one comes with it: *whose is this?* This chapter is about both, and then about why nobody can change the answer afterwards.

## What is listed

```snippet
file: backend/wsfs/main.py
from: async def read_history(
to: return History(versions=versions, more=more)
```

Two lists, put together by the server's clock:

- **The file's versions,** the same for everybody who may read the file, each with its author and its origin.
- **What only you can see:** your own texts that are not versions of the file. Texts that were refused, drafts, and saves that were kept beside it. Listing a classmate's would publish typing that they never shared.

The dialog adds what is still in your outbox, as "not sent yet". And it gathers a run of saves by one person with one origin, within two minutes, into one row that opens (`gatherBursts` in [`wsfs/history.ts`](frontend/src/lib/wsfs/history.ts)). A run or a question starts a row of its own, and so does a moment at which much of the file went.

## Origins

Each version says what was happening when it was made. These are the ten, with their comments:

```snippet
file: backend/wsfs/models.py
from: class Origin(str, enum.Enum):
to: # -- the tables
```

And here is what the dialog calls them:

```snippet
file: frontend/src/lib/workspace/versions.ts
from: export const originLabels: Record<Origin, string> = {
to: };
```

Three need a word more.

**`merge` has no author.** The host put it together, and at the moment it was made nobody's screen said it. A check in the database holds that (`user_id IS NOT NULL OR origin = 'merge'`), and the dialog names nobody. So "who wrote this line?" can't always be answered from one version. The versions around it, and the saves kept beside the file, have each person's own text.

**`rescue` has an author who may not have typed a word of it.** Their page saved what a page or a host that died had left on their screen. Without that origin, the student who happened to be looking would appear as the author.

**`program` is the server's word, and not a student's Python.** It means settings, starter files and copies. A file that a student's own program writes says `write`, with the student as its author.

The browser says the origin of what it sends, and is believed for the seven that are its own business. Nobody can claim to be the tutor, a program or the host. A request that does is no valid request:

```snippet
file: backend/wsfs/contract.py
from: StatedOrigin = Literal[
to: batch is judged."""
```

## "Kept beside the file"

Two people type at once. One's save becomes a version, the other's arrives a moment later and is kept beside ([A save](#a-save)). The second person finds theirs in History under that label, and nobody else does. The note explains it:

```snippet
file: frontend/src/lib/workspace/versions.ts
from: /** Why it isn't a version of the file, in full
to: (one.why ?? undefined);
```

They need no action. The words are in the file with the rest, and the merged version a row or two higher usually shows them. They are listed because of the times when that takes long. While the host is away, or a write waits for it, they are the only record of what their author did:

```snippet
file: backend/wsfs/history.py
from: THE SAVES KEPT BESIDE THE FILE TOO
to: """
```

"Not accepted" is something else. The server refused that text, and the row says why. A person's typing gets there only if the file was deleted, became bytes or has another document. What a *program* wrote gets there when somebody else had changed the file.

## Restore

Restore is one call. It writes the old text as a new version, so even a restore can be undone. It goes through the same outbox and is refused for the same reasons as any write:

```snippet
file: frontend/src/lib/workspace/History.svelte
from: const restore = async (version: HistoryVersion) => {
to: };
```

The restored text is no typing of anybody's. It is a write from outside, even in the tab that asked for it. The file says it at once. The host makes the change in the document and sends it to everybody in the room, the one who asked included ([Writes from outside](#outside-writes)). What a classmate typed since the version that was replaced stays, line by line. While the host is away the editor goes on showing the old text, and shows the restored one once it is back.

A page that didn't wait for that would type its next key into the old text and save that over the restore. Two checks hold it, a type test and a real browser in one tab, so that no other can bring it the text:

```snippet
file: frontend/src/lib/workspace/room.svelte.ts
from: export type CatchUpAfterOwnWrite = Expect<
to: >;
```

```run
cd frontend && npx vitest run src/lib/workspace/room.svelte.ts -t CatchUpAfterOwnWrite
DEV_ID=tour node e2e/browser/restore-open-file.mjs
DEV_ID=tour node e2e/browser/restore-while-typing.mjs   # a classmate types on in the file while it is restored
```

A deleted file isn't gone either. Once something is deleted, **Deleted files** appears under the file list, and each comes back with its text and its whole history. When somebody else deletes the file you have open, the notice that says so has a **Bring it back** button. The browser asks the server, and shows the file when the workspace's stream says it's there, because only the server knows whether its name has been taken since. [FILESYSTEMS.md](FILESYSTEMS.md) has the rules:

```snippet
file: frontend/src/lib/workspace/deleted.ts
from: export const bringBack = async (
to: };
```

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/wsfs/__tests__/undelete.py
```

## Whose id is whose

Now the harder question. A run's snapshot names a version by its id. The id was minted in the student's browser, and everybody in the workspace can read it, since the snapshot and the stream say it. Suppose the student's save hasn't arrived yet, and a classmate sends *another text* under the same id. If that were what the snapshot reads back as, it would say the student ran something they never saw. The tutor would answer about it, and a teacher would read it as theirs.

Forbidding it is harder than it looks. An earlier rule gave an id to whoever named it first, and it lost work: a save that was applied, then gone with a restored backup, and named meanwhile by a classmate's snapshot, was the classmate's when its author sent it again. So there are no owners. There are three rules instead:

```snippet
file: backend/wsfs/spent.py
from: ONLY WHAT WAS APPLIED IS EVERYBODY'S.
to: from __future__ import annotations
```

In other words:

1. **Applied once, for everybody.** An id that became a version is that version. Anything else sent under it is refused (`ID_TAKEN`).
2. **Everything else is filed under the id *and* its sender.** What a classmate sends under your id is kept as theirs, and can't touch or crowd out yours.
3. **Reading is always for somebody.** What an id says that was not applied depends on who asks. A snapshot is read for the person who took it.

The third is one function, and its three answers come in the order that matters. Your own version, or your own kept text. Then somebody else's version, if it was there when the snapshot was recorded. Never what another person had kept:

```snippet
file: backend/wsfs/spent.py
from: def reads(self, applied: Any | None, kept: Any | None)
lines: 32
mark: if applied is not None and self.user is not None and applied.user_id == self.user:
mark: if applied is not None and (self.before is None or applied.position <= self.before):
```

If neither fits, the answer is that the version isn't here. That is the truth until the student's own save arrives.

Its author can't change what an id says either. What was kept under it first is what it says for good. They may send it again and have it applied, but only with the text that was kept (`says_what_was_kept`):

```snippet
file: backend/wsfs/refusals.py
from: async def says_what_was_kept(
to: body, _ = _read_wanted_body(request)
```

One trust remains, and it lies in the live document, not in wsfs. Somebody who may *write* to a file, and builds their own updates, can take another person's client id in the live document. It can spoil what that person types next, in a file that they could have emptied anyway. It can't touch a version or a snapshot. [Known limits](#limits) says it in full.

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/wsfs/__tests__/spent_ids.py
DEV_ID=tour ./backend/cli/quicktest.sh backend/wsfs/__tests__/history.py
```
