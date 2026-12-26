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

The transport sends one write per file at a time. A save that is never answered is given up after a deadline and tried again. So is making a file, and what is written to a new file waits until the server has answered for the file itself. **Sending twice is safe**: the server records each transaction id once and answers a repeat with the first answer.

```snippet
file: frontend/src/lib/wsfs/transport.ts
from: * BOUNDED IN TIME. A save that is never answered
to: clearDrafts: async
```

Some answers mean "try again", and 503 is one of them. That matters for the next section:

```snippet
file: frontend/src/lib/wsfs/transport.ts
from: const TRANSIENT = new Set(
lines: 1
```

The file's bar says how far a save has got. **"Synced" means the server has answered** for everything on screen; it is "Saving" until then. After five seconds without an answer it is "Not saved yet: keep this page open". A page that closes before the answer sends one last write in a request that outlives it (`Workspace.rescue`). **Signing out waits for the answer** too, and after five seconds without one the menu says that work is only in this browser and asks again. If the next visit finds text the file has moved on from, the server keeps it in the file's history as "not accepted", and a toast says to look there.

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
to: raise busy from error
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

A save can wait in the outbox for minutes, or until the laptop is opened again the next day. Meanwhile others go on storing the same file. The waiting save was typed before theirs and doesn't have their lines, but the room does (the live document people type in together, in the [Sharing](#sharing) chapter). Simulated classes showed three things going wrong from there, and each now has its own piece of code.

**The save must not replace what others stored.** Several saves typed with no connection used to go out one after another, each saying it followed the newest version. The file then lost whatever a classmate had stored in between, for about five minutes in one class. Now each save writes down, the moment it is made, what its text was made from: a version the server gave out, or an earlier save of this browser's own that is still waiting. It is sent as following that and nothing newer. If a classmate has saved since, the server refuses it and keeps it in the history:

```snippet
file: frontend/src/lib/wsfs/writes.ts
from: * What its text was made from
to: item.after : (item.request
mark: acceptedTransactions.has(item.after)
```

**The file must not stay short.** If nobody has it open, nobody notices, and the file is what the tutor reads and what is handed in. A refused save leaves the file without this person's lines, too. So the page that sent it opens the file's room for a moment, which stores the whole. It does the same for a file that has only a draft from this person, which no save would put there:

```snippet
file: frontend/src/lib/workspace/unsent-rooms.ts
from: * See that the files those writes were of say what their rooms do.
to: await rooms.dispose();
mark: rooms.workspace.answered(
mark: rooms.openWhenItCan(
```

**The save must not be read as a deletion.** If the service loses a room just after the backend restarted, the file's history is all there is to judge the room by. A history can hold late saves from before that rule. Read in the order it was stored, such a save looks like somebody deleting everybody else's lines. But a transaction id carries the time it was made, so a save made before one the file already had gives itself away:

```snippet
file: backend/wsfs/room_loss.py
from: def as_in_order(
to: return whole[::-1]
mark: minted < newest
```

```run
cd frontend && npx vitest run src/lib/wsfs/writes.ts src/lib/workspace/unsent-rooms.ts
DEV_ID=tour ./backend/cli/quicktest.sh backend/wsfs/__tests__/room_loss.py
```

[SYNCING.md](SYNCING.md#what-must-always-hold) has every rule of this kind, each with the test that fails without it. Read it before you change how anything is saved.

## History and restore

The history route lists a file's versions, newest first. Drafts (work that never reached anybody) are shown to their author only. The dialog shows a version in the file's own editor (code colored, a deck or a whiteboard drawn), and compares it with the file now or with any other version, all without changing anything:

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

### A bug this tour found, and how it was fixed

The video above was the first thing recorded that restores a version in the only tab that has the file open, with live collaboration running, as production has it. The first recording showed the bug: after **Restore**, the editor still read `# oops`. A reload showed the restored text, so the server had it. And whatever was typed next was typed into `# oops` and saved over the restore.

How it was tracked down, so you can do the same:

1. The backend logs a line when it carries a write into a room. `docker logs wsfs-aitutor-backend-tour 2>&1 | grep carrying` showed the carry happening only after the reload, 16 seconds after the restore was accepted.
2. So the open tab never asked. A room asks the server to catch it up when the workspace's stream says its file was written:

```snippet
file: frontend/src/lib/workspace/rooms.ts
from: #tell(change: Change) {
to: }
```

3. The tab hears its own write the moment the write is queued, before the server has it. `workspace.at` answers from the outbox, so the room went straight on to ask for a catch-up, and the server had nothing new to carry. When the server's answer came, it announced nothing. A change that confirms a client's own work is silent by design (see the header of `frontend/src/lib/wsfs/changes.ts`).

The fix makes the room wait for the server's answer to a write of its own tab before asking:

```snippet
file: frontend/src/lib/workspace/room.svelte.ts
from: async #checkWrite(transaction: contract.Transaction) {
to: await this.catchUp();
mark: answered(transaction)
```

and the workspace learned to say when it has one:

```snippet
file: frontend/src/lib/wsfs/workspace.ts
from: answered: async (transaction, within = 30_000) => {
to: },
```

It's pinned twice. First, a type test beside the room. Its scenario records the order in which the answer came and the room asked, and fails without the wait:

```snippet
file: frontend/src/lib/workspace/room.svelte.ts
from: export type CatchUpAfterOwnWrite = Expect<
to: >;
```

```run
cd frontend && npx vitest run src/lib/workspace/room.svelte.ts -t CatchUpAfterOwnWrite
```

Second, an e2e check in a real browser. It uses one tab on purpose: a second tab with the file open hears the write after the server has it, asks then, and hides the fault.

```run
DEV_ID=tour node e2e/browser/restore-open-file.mjs
```

To see the bug for yourself, delete the `await this.rooms.workspace.answered(transaction);` line in `room.svelte.ts` (the tour stack's Vite reloads it) and run the check again: it fails with `"# oops# kept"`. Put the line back.
