# When things go wrong
<!-- nav: When things go wrong -->

One idea carries most of this chapter: **no one place is relied on to have what was typed**, and everything that brings it back may do so twice. Characters have names, so a second copy of one changes nothing. Saves and writes have ids, so a second arrival is answered like the first. That is why the answer to nearly every failure is "send it again".

Each section says what a person sees, what happens, and which code does it.

## The page is offline

*The bar says "Not saved yet: keep this page open" after five seconds. Typing goes on.*

The document in memory takes the typing, and `y-indexeddb` writes each change to this computer's disk. Saves pile up in the outbox. The pump tries again after half a second, then ever longer, up to thirty seconds, for as long as it takes:

```snippet
file: frontend/src/lib/wsfs/loop.ts
from: export const DEFAULTS
to: };
```

When the network is back, the saves go in their order. Each names the version it was typed on, which others may have moved past by then. So most are kept beside the file, and the characters they carry are put together with everybody else's by the host. **Nobody's lines are taken out by an old save, however old.**

## The page closes in the middle of that

*Nothing is seen. The next visit from this browser finishes it.*

A page that is closing can't wait for anything. IndexedDB answers in a later turn of the event loop, which may never come. `localStorage` answers at once. So the note comes first:

```snippet
file: frontend/src/lib/wsfs/rescue.ts
from: /** THE NOTE FIRST, THE REQUEST SECOND
to: return {
mark: stash(keptUnder, note);
mark: keepalive: fitsKeepalive(note)
```

The request may arrive although the page is gone, if it is under 60,000 bytes, which browsers allow. The next page to open the workspace in this browser sends the note again until it is answered (`recover`). It has the same id, so the server takes it once.

`pagehide`, which this hangs on, is not promised: a phone may drop a tab with no more than "hidden". So a page that is hidden makes an ordinary save as well:

```snippet
file: frontend/src/lib/workspace/leaving.ts
from: * HIDDEN IS THE LAST MOMENT ANYTHING IS PROMISED.
to: if (typeof window === "undefined")
```

## The host is down

*The bar says "Saved, not live". Carets are gone. A classmate's typing appears some seconds late.*

Files, saves, runs and history go on, since none of them touches the host. Typing travels by the other road. Ada's save brings her characters to the backend. The stream tells Ben's page that the file has a new version, or that it has not got what the file says. His room asks the backend for the document, and shows her words:

```snippet
file: frontend/src/lib/workspace/room-store.ts
from: * As long as a version is missing, the server is asked for the document again and
to: get #isToAsk(): boolean {
mark: void this.room.catchUp();
```

Then his page saves what both make, and that becomes the version.

**One thing waits:** a write from outside, in a file that people have open. The file says it at once and the tutor is told that it's written, but nobody's editor shows it until the host has merged it.

When the host is back it loads each document with what waits for it, and each page brings what it has.

## The host is killed in the middle of a store

*Nothing, or "Saved, not live" for a moment.*

Its store either arrived or it didn't, and [Writes from outside](#outside-writes) goes through both. The next host loads what is stored and what waits. Every page that joins brings what this one lacks: that is an ordinary Yjs sync, and needs no code of ours.

What is lost is what **only** the dead host had: characters that no save carried yet and no open page still shows. A page saves within two seconds, so that takes a person whose computer dies in the same two seconds.

If the author is gone and a classmate still has the words on screen, the classmate's page saves them, with the origin `rescue`. This table shows who is said to be the author, and why:

```snippet
file: frontend/src/lib/workspace/room-store.ts
from: * What the service had of a dead classmate's and could not store
to: >;
```

## The backend is down

*"Not saved yet" on every page. People in one file go on seeing each other type.*

Nothing can be stored, so everything waits where it is: saves in each outbox, documents in the host's memory. The host puts none of them down until the backend has them ([A keystroke](#keystroke)). It tells its operator, not the students: `/health` says `backend-silent` after ninety seconds.

After ten minutes tokens run out and the live typing stops too, until the backend answers for a new one.

If the host is *told to stop* while the backend is down, it tries for twenty seconds and then says in its log which documents it could not store: `NOT STORED before the end`. Whoever has them open brings them back.

## The database is put back to a backup

*A moment of "Saving", as a rule. A file made since the backup reappears.*

This is the failure that hides best. The pages are up, the server is up, and the server has *forgotten* things it had confirmed. A page that trusted what it had been told would say "Synced" over text that no longer exists anywhere else.

So the page looks for signs. The stream comes back and says that a file is at a version it was at *before*. Or it is at any other version than when the connection was cut. Or a save is kept beside the file for no reason the page knows of. On any of them it counts **nothing** as stored:

```snippet
file: frontend/src/lib/workspace/room-store.ts
from: * THE SERVER MAY HAVE BEEN PUT BACK TO A BACKUP
to: * As long as a version is missing
mark: if (isElsewhere && (isPutBack || isAnew)) this.#countNothingAsStored();
```

Then it asks the backend what it has, and brings the rest. No one has to type. If the page is closed before the answer comes, it leaves *all* of its document behind.

A file that the backup doesn't know at all is made again by whoever has it open, under its own id. Ten pages do so and one file comes of it:

```snippet
file: frontend/src/lib/wsfs/workspace.ts
from: * What makes whatever is open here and not in the server's `entries` again
to: return creates;
mark: await mutator.createAgain(lost, parent, text)
```

A file that somebody first typed in after the backup has *another* document now. The two are never merged. What the screen said goes to its author's History, and the page goes on in the new one ([Opening a file](#opening)).

So the advice in [DEPLOY.md](DEPLOY.md#restoring-one) is to ask people to **leave their pages open**. Their browsers are the newest backup there is. What no open page has is gone, and [Known limits](#limits) lists the other gaps.

## One student, two tabs

*Two carets, both theirs.*

Two tabs are two clients, like two people. Each has its own document in memory. The rest is shared, and each piece is made for that: the outbox in IndexedDB notes which page load queued each item, and whichever tab sends one, the server takes it once. Neither tab hears of the other's queue, so everything an item names is kept there with it, and a tab changes only what it finds there ([`indexed.ts`](frontend/src/lib/wsfs/indexed.ts)). The copy of a document on disk belongs to neither, and both add to it.

A shared *computer* is another matter. Copies, outbox and notes are kept by person, so that the next one to sign in doesn't save somebody else's words as their own:

```snippet
file: frontend/src/lib/workspace/collaborator.ts
from: * Whose copies they are. On a computer that is shared
to: /** The name of this machine's copy
```

## A document that is incomplete

*Everybody's own typing is saved. What several people type at once is not put together in this file.*

Yjs lets an update arrive before the characters it was typed after. It holds the update, and shows it nowhere, until those come. As a rule they do, within the second. If they never do (the one browser that has them is gone), the document says less than the person who handed the update in saw. A version made of it would take their words out of the file.

So the host asks for no version of such a document, and tells no page that it has one:

```snippet
file: hocuspocus/src/documents.ts
from: * Whether a document has all that its updates rest on.
to: /** The first message of y-protocols' sync
```

It says so in its log and in `/health` (`incomplete`), and `alert.sh` tells somebody after two minutes. The cure is a person: whoever typed there opens the file again in the same browser, which has the characters. [DEPLOY.md](DEPLOY.md#when-something-is-wrong) has the query that says who that is. The file mends by itself the moment they come.

## Stop is pressed while a program's write waits

*The terminal says what the program waits for. Stop ends it, and the write isn't made later.*

A program that writes a file waits until the server has said yes. If the server is busy or out of reach, it waits for as long as that lasts, and the terminal says so. It used to be told "failed" and end there, and the write, still in the queue, emptied the file a moment later.

Stop therefore has to do two things: end the program, and take the write back.

```snippet
file: frontend/src/lib/wsfs/mutations.ts
from: withdraw: (transaction) => {
to: undelete: (entry) =>
mark: withdrawnTransactions.add(transaction);
mark: giveUp(transaction, new Withdrawn("It was withdrawn."));
```

It is taken out of the queue, and the transport asks before each try whether anybody still wants it:

```snippet
file: frontend/src/lib/wsfs/transport.ts
from: * Whether what is being sent is still wanted
to: export type IsWanted
```

Two honest gaps, and the program is told of them in as many words ("may not have been saved"). A request that is already on its way may land. And if something else was made on top of the write in this browser, it stays, since that would make no sense without it.

```snippet
file: frontend/src/lib/wsfs/adapters/index.ts
from: export type Stopped = Table<
to: /** Nor by the transport
```

## Break it yourself

```run
DEV_ID=tour node e2e/browser/stalled-saves.mjs                # the network drops in the middle of typing
DEV_ID=tour ONLY=closing,cut node e2e/browser/service-away.mjs # a tab closed right after a key; the host, then the backend, out of reach
DEV_ID=tour node e2e/browser/host-away.mjs                    # stops and starts the containers: host, backend, both
DEV_ID=tour node e2e/browser/backup.mjs                       # a real backup is put back under pages that are open
DEV_ID=tour node e2e/browser/incomplete.mjs                   # a document that lacks characters, and its cure (about eight minutes)
```

The last three stop containers of the stack that `DEV_ID` names. Don't run them on a stack somebody is using.
