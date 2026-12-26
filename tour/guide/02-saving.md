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
to: openDocument: async
```

Some answers mean "try again", and 503 is one of them. That matters for the next section:

```snippet
file: frontend/src/lib/wsfs/transport.ts
from: const TRANSIENT = new Set(
lines: 1
```

The file's bar says how far a save has got. **"Synced" means the server has answered** for everything on screen; it is "Saving" until then. After five seconds without an answer it is "Not saved yet: keep this page open". A page that closes before the answer sends it once more in a request that outlives it (`Workspace.rescue`). **Signing out waits for the answer** too, and after five seconds without one the menu says that work is only in this browser and asks again. The next visit from that browser sends whatever got no answer. What others wrote in the file meanwhile doesn't matter: a save says what was typed, and where, and goes in beside theirs. It is refused only if the file was deleted or isn't text any more, or if the person may no longer write there. The server keeps the text in the file's history then, as "not accepted", and a toast says to look there.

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

## A save that lands late

A save can wait in the outbox for minutes, or until the laptop is opened again the next day. Meanwhile others go on saving the same file. A whole text would be out of date by then: put in the file, it would take out what they stored; refused, it would leave this person's lines out.

So what is typed in an open file isn't saved as a text. Its editor is bound to a [Yjs](https://docs.yjs.dev) document (the [Sharing](#sharing) chapter), which gives every character an identity as it is typed. A **save** carries the characters typed since the last one, and which ones were deleted. The server has each file's document as well. It adds the characters to it, and the file says what the document does:

```snippet
file: backend/wsfs/service.py
from: async def _apply_save(
to: await _announce(submission, rows))
mark: _take_in(submission, document, request)
mark: document.text
```

A save is never out of date, then, however late it comes and in whatever order. Sent twice, or brought by two people, it adds nothing the second time. Only one thing can be wrong with it: it may build on characters that the server hasn't got, as after a restored backup. The server takes none of it then, and says what it has, and the browser asks for all of that, and sends what its own document has beyond it:

```snippet
file: frontend/src/lib/workspace/room-store.ts
from: #beyond(sent?: Y.Snapshot)
to: return Y.snapshotContainsUpdate(
mark: Y.encodeStateAsUpdate(this.room.doc
```

**A program's write is a text,** since a program knows of no characters. So is the tutor's, and a version that is restored. It is put into the document as the change its writer made to the text they had read, line by line, beside what others typed meanwhile. What the writer wrote is a version as they wrote it, and where the two differ, what the file says after is another:

```snippet
file: backend/wsfs/service.py
from: async def _merge_into(
to: return document.text
mark: merge, document.text, change
```

The tests spend afternoons at random with everything going wrong: the service loses a room or goes back in time, the backend dies before or after it commits, tabs are killed, programs write. Every word typed is numbered. In the end each must be in the file and on every screen, once:

```snippet
file: backend/wsfs/__tests__/protocol.py
from: assert newcomer.text() == text
to: assert not (back :=
```

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/wsfs/__tests__/protocol.py
cd frontend && npx vitest run src/lib/workspace/rooms.ts      # the same, from the browser's side
```

[SYNCING.md](SYNCING.md#what-must-always-hold) has every rule of this kind, each with the test that fails without it. Read it before you change how anything is saved.

## History and restore

The history route lists a file's versions, newest first. What was refused, and drafts (what was on screen as the file was deleted, or something else was written over it), are shown to their author only. The dialog shows a version in the file's own editor (code colored, a deck or a whiteboard drawn), and compares it with the file now or with any other version, all without changing anything:

```snippet
file: backend/wsfs/main.py
from: async def read_history(
to: return History(versions=versions, more=more)
```

Restore, in the browser, is one call. It writes the old text as a new version through the same outbox, so it's refused the same way a write would be (for example, read-only for this person):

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

### A bug this tour found

The video above was the first thing recorded that restores a version in the only tab that has the file open, with live collaboration running, as production has it. The first recording showed a bug: after **Restore**, the editor still read `# oops`. A reload showed the restored text, so the server had it. And whatever was typed next was typed into `# oops` and saved over the restore.

The tab heard its own write the moment it was queued, before the server had it. So it asked the server what was new, and nothing was. When the server's answer came, nothing announced it: a change that confirms a client's own work is silent by design (see the header of `frontend/src/lib/wsfs/changes.ts`).

An open file doesn't listen for changes to the file tree, for that reason. The workspace's stream tells it of every write the server has accepted, whoever made it, along with what the write changed in the file's document:

```snippet
file: frontend/src/lib/workspace/room.svelte.ts
from: hear(version: contract.Version, document?: string, update?: string): void {
to: void this.catchUp();
mark: Y.applyUpdate(this.doc, fromBase64(update), THE_FILE);
```

It's pinned twice. First, a type test beside the room, where the server hears of the restore three seconds late:

```snippet
file: frontend/src/lib/workspace/room.svelte.ts
from: export type CatchUpAfterOwnWrite = Expect<
to: >;
```

```run
cd frontend && npx vitest run src/lib/workspace/room.svelte.ts -t CatchUpAfterOwnWrite
```

Second, an e2e check in a real browser, in one tab, so that no other can bring it the text:

```run
DEV_ID=tour node e2e/browser/restore-open-file.mjs
```

To see the bug for yourself, take the `applyUpdate` line out of `hear` in `room.svelte.ts` (the tour stack's Vite reloads it) and run the check again: it fails with `"# oops# kept"`. Put the line back.
