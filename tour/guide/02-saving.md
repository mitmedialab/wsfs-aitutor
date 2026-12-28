# Every keystroke kept: how a save reaches the server
<!-- nav: Saving and history -->

```video
name: student-restores-a-version
poster: 17
caption: A student deletes a file's body by mistake, opens the file's history, views the version the lab started with, and restores it.
```

Try it with `tour/demo.sh state student`. Open `stats.py`, change it, then press the history button in the file's bar.

Nothing in the workspace is ever overwritten. Every file is a log, and each save appends one version to it. A version is named by the **transaction id** the browser minted for it (a UUIDv7, so it carries the time it was typed). History lists the log. Restore appends one more version whose text is an old one, so even a restore can be undone. The concepts are in [CONCEPTS.md](CONCEPTS.md#the-file-system-wsfs). This chapter follows one save from the editor to Postgres.

## In the browser: the outbox

Every change goes into an outbox first. It's a queue in memory with a copy in IndexedDB, so a save survives a closed tab, a dead network or a crashed browser. A browser that won't keep the copy (its storage is off, full, or cleared while the page is open) still sends everything, and a banner asks the person to keep the page open until each file says "Synced". The file's header explains the design, and the history of why:

```snippet
file: frontend/src/lib/wsfs/outbox.ts
from: * The queue of work this client has accepted
to: */
```

Its tests are types beside the code (see the previous chapter), and the comments state the rules:

```snippet
file: frontend/src/lib/wsfs/outbox.ts
from: declare namespace queue {
to: export type Chain = Expect<
```

```run
cd frontend && npx vitest run src/lib/wsfs/outbox.ts
```

The pump ([`writes.ts`](frontend/src/lib/wsfs/writes.ts)) has one write per file on its way at a time. A request that is never answered is given up after a deadline, and sent again. So is making a file, and what is written to a new file waits until the server has answered for the file itself. **Sending twice is safe**: the server records each transaction id once and answers a repeat with the first answer.

```snippet
file: frontend/src/lib/wsfs/transport.ts
from: * BOUNDED IN TIME. A save that is never answered
lines: 17
```

Some answers mean "try again", and 503 is one of them. That matters for the next section:

```snippet
file: frontend/src/lib/wsfs/transport.ts
from: const TRANSIENT = new Set(
lines: 1
```

The file's bar says how far a save has got. **"Synced" means the server has answered** for everything on screen; it is "Saving" until then. After five seconds without an answer it is "Not saved yet: keep this page open". A page that closes before the answer sends it once more in a request that outlives it (`Workspace.rescue`). **Signing out waits for the answer** too, and after five seconds without one the menu says that work is only in this browser and asks again. The next visit from that browser sends whatever got no answer. What others wrote in the file meanwhile is no reason to refuse it ([below](#two-people-save-at-once)). A save is refused only if the file was deleted, isn't text any more or has begun anew, or if the person may no longer write there. The server keeps the text in the file's history then, as "not accepted", and a toast says to look there.

```snippet
file: frontend/src/lib/workspace/saved.ts
from: /** What to say of an open file at `now`
to: return SYNCED;
```

## On the server: one write at a time, per workspace

The route is short. It holds the workspace's **controller** and asks it to run the write:

```snippet
file: backend/wsfs/main.py
from: @router.post("/workspaces/{workspace_id}/transactions")
to: status_code=409 if outcome.response.rejected else 200,
mark: controller.submit(
```

The controller is a per-process queue. A write waits for the ones before it, runs, and hands its events to every open stream (other tabs, other people) **in commit order** before the next one starts:

```snippet
file: backend/wsfs/controller.py
from: async def submit(self, fn: SubmitFn[T]) -> T:
to: self._serial.release()
mark: asyncio.timeout(QUEUE_WAIT_SECONDS)
mark: queue.put_nowait(event)
```

Inside, a unit of work opens a database transaction, **bounds how long it may hold the workspace**, and locks the workspace's row before it reads anything. The lock is what makes two processes, a deploy's overlap or a script safe to run against one workspace:

```snippet
file: backend/wsfs/main.py
from: stored = await _stored_blobs(backend, bodies)
to: yield service.Submission(
mark: limits.bound_the_hold(session)
mark: Positions.lock(
```

The limits are four numbers, each explained where it is set. A write that would wait or hold longer is answered **503 with Retry-After**, the transport above retries it, and the outbox loses nothing. Read them before you deploy:

```snippet
file: backend/wsfs/limits.py
from: | limit | bounds | enforced by |
to: is bounded instead, which is what a wedge looks like.
```

```snippet
file: backend/wsfs/limits.py
from: async def bound_the_hold(
to: )
```

Then the write is judged. The checks come in order: is it a replay (answer as before), may this person write, is the id taken, would it be refused (a stale `content_version`, a name taken in the folder). Only then is it applied:

```snippet
file: backend/wsfs/service.py
from: async def adjudicate(submission: Submission, request: SubmittedRequest) -> Outcome:
to: return await _APPLICATION[request.op](submission, request)
mark: _find_earlier_outcome
mark: Refusal.READ_ONLY
```

### Text the database can't hold

Two characters fit in a browser's string and in no Postgres column: U+0000, which a C program prints by printing one byte too many, and half of an emoji, which JavaScript makes by cutting a string in the wrong place. A save holding one used to fail with a 500. The outbox did its job and sent it again, for ever, and the workspace could not be opened. So text is made storable as it comes in, before anything else looks at it:

```snippet
file: backend/utils/storable.py
from: def storable(value: Any
to: the client sends again for ever.
```

If you add a field that takes a client's text, give it the same validator (`TextBody.content` in `backend/wsfs/contract.py` shows how).

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/wsfs/__tests__/unstorable.py
```

### What proves it

Two processes writing one version at once: exactly one wins, and the rest are refused with `ALREADY_WRITTEN`. The test runs a second `ControllerRegistry`, which is what a second server process would have, and widens the race window on purpose:

```snippet
file: backend/wsfs/__tests__/two_writers.py
from: real_cas = service._cas
to: assert refused == [Refusal.ALREADY_WRITTEN] * (PROCESSES - 1)
```

And the hold limits, one test per limit. Each makes the wedge it describes (a lock held by another session, a stuck write in the queue, a transaction stalled between statements, a statement that runs too long) and checks that the next writer is told to come back rather than left waiting:

```snippet
file: backend/wsfs/__tests__/held.py
from: async def test_a_writer_behind_another_process_s_lock_is_told_to_come_back(
to: assert now.json()["content"] == "while it was held\n"
mark: LOCK_TIMEOUT
mark: status_code == 503
```

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/wsfs/__tests__/two_writers.py
DEV_ID=tour ./backend/cli/quicktest.sh backend/wsfs/__tests__/held.py
DEV_ID=tour node e2e/browser/stalled-saves.mjs        # the network drops for 10s mid-typing; nothing is lost
```

## Two people save at once

Two students have `stats.py` open. Both type, and half a second later both browsers save. What is the file now? And when one of them asks the tutor *what's wrong with my code?*, which code is theirs?

Those are two questions, and the app keeps two answers.

**A version is what one client could see at that moment, and what a person saw is their save.** It is the text on their screen, to the letter, whoever had typed it. Nothing is merged into it afterwards. A run and a question to the tutor name it, so the tutor reads what that student was looking at:

```snippet
file: backend/wsfs/service.py
from: async def _apply_save(
to: return outcome
mark: is_newest = request.content_version == node.content_version
mark: documents.find_oldest_write(session, node.id) is None
mark: _keep_beside(submission, request, Refusal.NOT_SEEN)
mark: documents.hand_in(
```

A save says which version of the file its author had seen (`content_version`). If that is still the newest, the save is what the file says now. If somebody else got in first, it is **kept beside the file**: stored under its id, readable for good, and answered `{"rejected": false, "draft": true}`. Nobody is told of an error, because there is none.

**What the file says is what both of them typed.** That can't be worked out from two texts without guessing. So an open file is a [Yjs](https://docs.yjs.dev) document (the [Sharing](#sharing) chapter), which gives every character an identity as it is typed. The **documents' host** merges the two students' characters, and once they pause for a second it hands the outcome to the backend, which makes a version of it. That version was on nobody's screen, so it has no author, and History calls it "merged typing". The host is one more client here: it submits a text, and the backend decides:

```snippet
file: backend/wsfs/service.py
from: async def hold_document(
to: return await _acknowledge(submission, await _append_text(submission, row, text))
mark: documents.is_any_waiting(session, entry_id)
mark: if text == line_feeds(standing):
mark: origin=Origin.MERGE,
```

The backend never reads the document. It stores the bytes, and the text the host says they make.

Neither student's typing depends on the host being there. A save also carries the characters that the server isn't known to have, and the backend keeps those until the host has come for them. They may reach the host twice, by the websocket and by the save: the same characters, so the text is there once.

```snippet
file: frontend/src/lib/workspace/room-store.ts
from: #typed(origin: contract.StatedOrigin): Typed {
to: isLive: room.hasAll,
mark: text: room.text.toString(),
mark: update: this.#beyond()
```

So a save that waited in the outbox until the next day takes nobody's lines out. It is kept as what its author saw, and its characters go in beside everybody else's.

**A program's write is a text,** since a program knows of no characters. So is the tutor's, and a version that is restored. It is what the file says at once, as the writer wrote it, whether the host is there or not. If the file has a document, the write also waits for the host, as the two versions it lies between:

```snippet
file: backend/wsfs/service.py
from: async def _apply_write(
to: return await _acknowledge(submission, rows)
mark: documents.wait_for_merge(
mark: submission.told.pulls.add(room)
```

The host then makes the same change in the document. It asks the backend where the change goes in what the document says by now, line by line, beside what others typed meanwhile. It makes it in a copy, and **stores the copy before anybody sees it**. So a host that dies in the middle leaves the write waiting or leaves it stored, and it is never there twice:

```snippet
file: hocuspocus/src/documents.ts
from: async #mergeAll(
to: if (kept.making !== undefined) return;
mark: this.#backend.merge(
mark: kept.making = { id, copy };
mark: this.#store(document)
```

Until that is done, everybody's saves are kept beside the file. A page that has heard of the write and hasn't got its words would put the old text back.

The tests spend afternoons at random with everything going wrong: the host is killed or goes away, the backend dies before or after it commits, tabs are killed, programs write. Each save is read back, and must be what was on that screen. Every word typed is numbered, and in the end each must be in the file, in its document and on every screen, once:

```snippet
file: backend/wsfs/__tests__/protocol.py
from: text = await self.world.text()
to: assert not (back :=
mark: check_what_was_sent()
```

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/wsfs/__tests__/protocol.py
cd frontend && npx vitest run src/lib/workspace/rooms.ts      # the same, from the browser's side
cd hocuspocus && npm ci && npm test                           # and from the host's
```

[SYNCING.md](SYNCING.md#what-must-always-hold) has every rule of this kind, each with the test that fails without it. Read it before you change how anything is saved.

## History and restore

The history route lists a file's versions, newest first. Each says what it was made for, its **origin**: a pause in the typing, a run, a question to the tutor, leaving the file, a restore, the tutor, a program, or a merge. The browser says its own, and can't claim the last three:

```snippet
file: backend/wsfs/contract.py
from: StatedOrigin = Literal[
to: batch is judged."""
```

 What was refused, and drafts (what was on screen as the file was deleted, or something else was written over it), are shown to their author only. Saves kept beside the file are left out: what they typed is in the file with the rest. The dialog shows a version in the file's own editor (code colored, a deck or a whiteboard drawn), and compares it with the file now or with any other version, all without changing anything:

```snippet
file: backend/wsfs/main.py
from: async def read_history(
to: return History(versions=versions, more=more)
```

Restore, in the browser, is one call. It writes the old text as a new version through the same outbox, so it's refused the same way a write would be (for example, read-only for this person), and says that it is a restore:

```snippet
file: frontend/src/lib/workspace/History.svelte
from: const restore = async (version: HistoryVersion) => {
to: };
```

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/wsfs/__tests__/history.py
```

A deleted file isn't gone either. Once something is deleted, **Deleted files** appears under the file list, and each comes back with its text and its whole history. When somebody else deletes the file you have open, the notice that says so has a **Bring it back** button, which opens the file again. The browser asks the server and shows the file when the workspace's stream says it's there, because only the server knows whether its name has been taken since. [FILESYSTEMS.md](FILESYSTEMS.md) has the rules:

```snippet
file: frontend/src/lib/workspace/deleted.ts
from: export const bringBack = async (
to: };
```

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/wsfs/__tests__/undelete.py
```

### A restore in the file you have open

The video restores a version in the only tab that has the file open. The restored text is no typing of that tab's: it goes to the server as a write, and the editor must come to show it. Otherwise the next key would be typed into the old text, and saved over the restore.

The change comes back the way a classmate's typing does. The host merges it into the document and sends it to every browser in the room, the one that asked for it included. While the host is away the file says the restored text, and the editor shows it once the host is back. What others *typed* reaches such a tab all the same: it asks the backend for that. The workspace's stream tells every open file of each version the server has accepted, whoever made it, and the room decides whether it has to ask:

```snippet
file: frontend/src/lib/workspace/room.svelte.ts
from: hear(version: contract.Version, document = version): void {
to: }
mark: this.catchUp();
```

```snippet
file: frontend/src/lib/workspace/room-store.ts
from: hear(version: contract.Version): boolean {
lines: 7
mark: if (!this.room.isLive) return true;
```

Two checks hold it. A type test beside the room, where the server hears of the restore three seconds late:

```snippet
file: frontend/src/lib/workspace/room.svelte.ts
from: export type CatchUpAfterOwnWrite = Expect<
to: >;
```

```run
cd frontend && npx vitest run src/lib/workspace/room.svelte.ts -t CatchUpAfterOwnWrite
```

And a check in a real browser, in one tab, so that no other can bring it the text:

```run
DEV_ID=tour node e2e/browser/restore-open-file.mjs
```
