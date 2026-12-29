# Every keystroke kept: how a save reaches the server
<!-- nav: Saving -->

Nothing in the workspace is ever overwritten. Every file is a log, and each save appends one version to it. A version is named by the **transaction id** the browser minted for it (a UUIDv7, so it carries the time it was typed). [History](#history) lists the log and brings an old version back. The concepts are in [CONCEPTS.md](CONCEPTS.md#the-file-system-wsfs).

This chapter follows one save from the editor to Postgres: how it survives the trip, and how it is stored exactly once. The ten chapters after it are about syncing: several people, the tutor and programs changing one file. They build on this one, so read it first. Try it with `tour/demo.sh state student`: open `stats.py` and change it.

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

What the outbox holds is what this browser shows, too: a file reads as its newest queued text, whether or not the server has answered.

### What the bar says

The file's bar says how far a save has got. One function decides what, the most pressing thing first:

```snippet
file: frontend/src/lib/workspace/saved.ts
from: /** What to say of an open file at `now`
to: return facts.notInFileSince === undefined ? SYNCED : CATCHING_UP;
mark: if (isLate(facts.unansweredSince)) return LATE;
```

**"Synced" means that everything on screen has reached the server.** The backend has answered for it, or the documents' host has it, which gives it to the backend within seconds ([Who has what](#who-has-what) says what that host is). Until then it is "Saving". After five seconds without an answer it is "Not saved yet: keep this page open". "Saved, not live" means that nothing is in danger and other people's typing arrives late.

A page that closes before the answer sends the save once more, in a request that outlives it, and leaves a note in this browser's storage for its next visit ([When things go wrong](#failures)). **Signing out waits for the answer** too. After five seconds without one the menu says that work is only in this browser, and asks again.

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

Then the request is judged. Read the checks in order: is it a snapshot or a run (they change no file); is the id somebody else's; was it answered before (then the same answer again); was it kept beside the file before; may this person write; would it be refused. Only then is it applied:

```snippet
file: backend/wsfs/service.py
from: async def adjudicate(submission: Submission, request: SubmittedRequest) -> Outcome:
to: return await _APPLICATION[request.op](submission, request)
mark: spending is not None and spending.by != submission.user
mark: _find_earlier_outcome(
mark: _is_kept_already(
mark: Refusal.READ_ONLY
```

`_APPLICATION` has one function for each operation. Two of them write text over text, and the difference between them is the subject of the next chapters:

| Operation | Who sends it | What it says |
| --- | --- | --- |
| `save` | an editor | "this is on my screen, I typed it on version X, and here are the characters" |
| `write` | a program, the tutor, a restore | "make the file say this, instead of version X" |

A `write` made on a version that is no longer the newest is refused (`ALREADY_WRITTEN`), and its sender reads the file and tries again. A `save` never is: its author saw what they saw. [A save](#a-save) follows one through its function.

**When is a save refused, then?** When the file is deleted, isn't text any more, never existed or has begun anew as another document. When the person may not write there. When its characters can't be read, or are more than about 12 MB in one save. When the file's newest version is damaged. And when its id is somebody else's. Each refusal is stored with the text that came with it, so its author can still read it in History, as "not accepted". Only the last case is the exception: of a request under somebody else's id, nothing but the fact that it was sent is kept ([Whose id is whose](#history)).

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

### Damage is said, not saved over

A version is stored as what changed since the one before it. If a stored row were ever damaged, everything after it would read wrongly, and a save computed on top of it would make the damage permanent. So every version's row says how many bytes its text has, and a text that comes out at another length is never answered: it raises `DamagedText`. You will see it caught in several of the snippets below: a save on such a file is refused (`UNREADABLE`) or kept beside it, never applied. A change of the same length would slip past that. `scripts/check_history.py` puts every version of every file together again each night in production, and finds it ([Operating it](#operating)).

## Two people save at once

Two students have `stats.py` open. Both type, and half a second later both browsers save. What is the file now? And when one of them asks the tutor *what's wrong with my code?*, which code is theirs?

Those are two questions, and the app keeps two answers.

**A version is what one client could see at that moment.** A student's save is the text on their screen, to the letter, whoever had typed it. Nothing is merged into it afterwards. A run and a question to the tutor name it, so the tutor reads what that student was looking at.

**What the file says is what both of them typed.** That can't be worked out from two texts without guessing. It takes the characters, each with an identity from the moment it is typed, and something that puts them together. That is live collaboration, and it is another service's job.

The next chapter says who does what. The chapters after it follow a keystroke, a save, a snapshot and a write from outside, each through the code.
