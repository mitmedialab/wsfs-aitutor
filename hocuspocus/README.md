# The service that files are edited together through

A small Node service around [Hocuspocus](https://tiptap.dev/docs/hocuspocus),
which merges what people type in one file and sends it to each other. It
listens on one port, for browsers (a websocket) and for the backend (HTTP).

It is one more client of wsfs, the backend's file system: it submits the text it
merged, and wsfs decides whether that is what the file says. It decides nothing
about files, versions or who may open them, and wsfs works without it.

It isn't used for versioning, and has no disk of its own. Its working state is each
file's document. The backend keeps that, as bytes that it never reads, and hands
them out again. If this service stops, people type
on, and their browsers bring back whatever it had not handed over.
[SYNCING.md](../SYNCING.md) has the whole of it.

| File | What it does |
|---|---|
| [`src/main.ts`](src/main.ts) | Reads the settings, starts, and on SIGTERM stores everything first. |
| [`src/server.ts`](src/server.ts) | The port: browsers' sockets, and what the backend may ask. |
| [`src/documents.ts`](src/documents.ts) | The open documents: loading, storing, trying again, merging a write from outside. |
| [`src/backend.ts`](src/backend.ts) | What this service asks of the backend, and why somebody is refused. |
| [`src/seed.ts`](src/seed.ts) | A file's first document, which browsers make alike. |
| [`src/token.ts`](src/token.ts) | Who may join a room. |

## Running it

Node 24 runs the TypeScript as it is. `./dev.sh` and `prod.sh` start it in a
container ([`Dockerfile`](Dockerfile)). By hand:

```bash
npm ci
HOCUSPOCUS_SECRET=... BACKEND_URL=http://localhost:8001 npm start
```

| Setting | |
|---|---|
| `HOCUSPOCUS_SECRET` | The same as the backend's. It signs people's tokens, and each of the two shows it to the other. |
| `BACKEND_URL` | Where the backend answers. |
| `PORT` | 1234 if not set. |

RUN ONE OF IT. Two would each hold a document of the same file, and people on one
wouldn't see what people on the other type until both had stored it.

## Tests

```bash
npm ci                    # once
npm test                  # about twenty seconds; nothing beside node is needed
AFTERNOONS=200 npm test   # with more afternoons at random (test/afternoons.test.ts)
npm run check             # types
```

They have real browsers' code (`@hocuspocus/provider`) and a small model of the
backend (`FakeBackend` in [`test/people.ts`](test/people.ts)), which can be
away in each way the real one is: it ends the call, answers 503, never answers,
has something else answer for it (403 and a page),
refuses the secret, loses its answer after it stored, and has its database put
back to an earlier day.
[`test/shapes.test.ts`](test/shapes.test.ts) holds what this service sends,
and what that model answers, to the backend's own shapes
([`test/backend-shapes.json`](test/backend-shapes.json), which the backend
writes and a test of its own keeps current).

## With the real backend

The tests above have a model of the backend. [`seam/seam.mjs`](seam/seam.mjs)
runs this service against the real one, with no browser and no Docker: pages
that are the provider browsers join with, saves as a page sends them, writes
from outside, and both processes killed at random and started again. It needs
`poetry` with the backend's packages installed, and a Postgres in which it may
make the database `wsfs_seam` (it drops one an earlier run left).

```bash
SEAM_DB_HOST=127.0.0.1:5432 SEAM_DB_USER=postgres SEAM_DB_PASSWORD=postgres node seam/seam.mjs
SEAM_SEED=7 SEAM_ROUNDS=10 node seam/seam.mjs   # other afternoons, and more of them
```

Three rounds take about half a minute. It ends with "nothing wrong", or with
what was and where the two logs are: a word that is not in the file once, a
save that doesn't read back to the letter, a page told it has a version it
lacked, or a file that never came to rest. [`seam/backend.py`](seam/backend.py)
starts the backend for it, with a made-up class and two routes of its own. CI
runs one round of each of three seeds after the backend's suite, in the job
that has the Postgres (`.github/workflows/test.yml`); more rounds are run by
hand.

## Stopping it

Told to stop (SIGTERM), it stores every document that is unstored, for 20
seconds at most, and then says in its log which it could not: `<room>: NOT
STORED before the end`. The 20 seconds end when they end, also while a store
waits for a backend that doesn't answer, so the line is always said before
whoever stops it (compose, after 30 seconds) ends it. Browsers that have such a
file open bring back what it had.

## Who can reach it

Anybody can open a connection to this service, signed in or not: only a token
lets them into a room. A request to join whose `Host` is no address is answered
400, and one whose sender is gone before the answer ends nothing. The process
goes on after an error nobody caught only when it is a connection that ended
(`isOnlyAWire` in [`src/server.ts`](src/server.ts)); after any other it ends
and is started again, since what it has in memory is then not to be trusted
with files.

## How it is doing

`GET /health` answers without being asked who asks, always with all of this.
It answers 200 when `why` is null and 503 when it is anything else.

| Field | |
|---|---|
| `ok` | `why` is null. |
| `why` | null, or the first of these that holds. `backend-refuses`: the backend's last answer was that it doesn't take this service's secret (401). `backend-silent`: the backend has not answered this process yet, or not for 90 seconds. Only an answer of its own counts: one of the statuses its internal routes give (200, 401, 404, 409, 410, 412, 422), said as JSON. A 403 or a page from a proxy on the way is silence, and the log says what answered. `owed`: the oldest of what the next eight fields count is 300 seconds old or more. |
| `documents`, `connections` | Documents open, and connections to them. |
| `unstored`, `oldestUnstoredSeconds` | Documents that say something the backend was not given yet, and for how long the oldest has. While people type that is a few seconds. |
| `unmerged`, `oldestUnmergedSeconds` | Open documents with a write from outside that is not merged into them, and for how long the oldest has. |
| `waiting`, `oldestWaitingSeconds` | Documents the backend listed when it was last asked what waits (`GET /internal/documents/waiting`, every 30 seconds), and for how long it says the oldest has. |
| `incomplete`, `oldestIncompleteSeconds` | Documents, open or not, that hold an update whose earlier characters are missing, and for how long the oldest has. No version is made of one until they come. |
| `backendSilentSeconds`, `backendRefuses` | How long ago the backend last answered anything, counted from this process's start if it never has; and whether its last answer was a 401. |

A number of seconds that grows is something that fails: the log says what.
This process asks the backend what waits as it starts and every 30 seconds, and
every 5 seconds while the backend doesn't answer. So it is well within about 5
seconds of the backend being there, and stays well while the backend is
replaced, for up to 90 seconds. The seconds are set by `silentMs` and `owedMs`
in [`src/documents.ts`](src/documents.ts). `health.sh` shows these and
`alert.sh` tells somebody ([DEPLOY.md](../DEPLOY.md)).

## What waits, and how it is let go

The backend keeps what waits for a document as rows: what a browser handed in
with a save (`update`), and a write from outside (`write`, below). Each row has
a `key` that no two rows ever have. This service is given all of them when it
loads a document, when it asks (`pull`), and in the answer to every store.

EVERY UPDATE THAT IS LISTED IS TAKEN IN, each time it is listed: twice is the
same as once. A store names the keys of the updates its document has
(`absorbed`) and of the one write it has (`wrote`), and the backend lets go
exactly those. Nothing is let go by its place in an order, and this service
keeps no count of how far it has got. So when the backend's database is put
back to an earlier day while this service runs on, nothing that was typed is
lost: what waits again is taken in again or named again, and what is new has a
new key, whatever id it was given.

A write is made in a document once, with one exception. This service
remembers the keys of the writes it made in each open document (the newest
thousand). A write it made that the backend lists again is named again in the
next store and not merged again. A document it loads has no such memory and
needs none: the backend hands over the document and what waits as they were at
one moment, and lets a write go in the step that stores the document that has
it, so a write that waits is not in the document that was handed over.

THE EXCEPTION: A WRITE CAN BE MADE TWICE AFTER THE DATABASE WAS PUT BACK to a
day when it waited. That happens when this service no longer knows it made the
write: the document was put down and loaded since, the service was started
again, or the write was made more than a thousand writes of that document ago.
The file then has the write's words twice
([SYNCING.md](../SYNCING.md), "A backup made while a write from outside waits").

A write that was noted and not made yet is forgotten only on two words of the
backend: its newest list has the write no more, and it answers that it has no
such versions of the file (404 to `POST /internal/merge`). That is a database
put back to before the write. Either word alone changes nothing: a list lacks a
write whose store was answered and not heard, and a backend that only fails to
answer still has it.

An update that was handed in without what it was typed after is held by Yjs
and shows nowhere in the text. While a document holds such a one, its stores
ask for no version and no page is told that it has one (below): the file says
what the person who saved saw, and a version from here would take their words
out. Every such store has the backend count the file's waiting from that
moment, so `waiting` never grows old for it. This service keeps since when each
document has not been whole, open or not (`incomplete` in `/health`), says so
in its log once, and `/health` says `owed` after five minutes if what is
missing never comes.

ONLY WHOEVER LOADED A DOCUMENT LAST MAY STORE IT. This service makes up a name
for each loading of a document, gives it as it loads the document (`GET
...?loader=`) and with every store of it, and the backend takes a store only
under the name it was last given (else 412). A pull asks under no name and
only reads: a process that died with a pull and a store under way must not have
the pull make it the loader again, after the next process loaded. So a store that a process
which died had under way can't land after the next process has loaded the
document. Without that, such a store with a write from outside in it would put
the write in the stored document and let it go, after the next process had
noted it to make it too: a page that read the first one's document from the
backend would bring its characters, and the words would be there twice. The
revision doesn't keep it out: the next process has stored nothing yet, so the
dead one's is the newest. A process that lives and is refused (the database
was put back to a day before it loaded the document, or another process
loaded it) asks for the document again under its name, which makes it the
loader under a new name, takes into its document what is stored there by
then, and stores: nothing of either is lost. A write that waits no more by
then was made by whoever stored that: it is not made here again, and a copy
of this process's that has it is dropped, so its words are not there twice.
Only one store with a write is ever taken, whoever's: the backend takes
stores of one document one at a time, and the other process is refused or
loads what has it. Two hosts running at once are still not how this service
is run: each store of one makes the other ask and store again.

A document that was put down is never stored again, and nothing is taken into
it: an answer of the backend that comes after that is asked for again, of the
document its room has by then. Else a slow answer would store the older
document over what somebody typed since.

## Telling a page which version it has

A page saves on top of the version of the file that its document has. It may
take a version as one it has only when this service says so: the backend's own
news of a version can reach a page before the characters do, and a save made
then would take them out of the file.

The word is a Hocuspocus stateless message on the document's socket, with the
payload `{"includes":"<version id>"}`. It is put on the socket AFTER every
update of the document that was waiting to be sent (`#tell` in `documents.ts`
calls `document.flush()` first: Hocuspocus holds updates back for a moment and
sends a stateless message at once). So a page that gets it has every character
of that version. It is sent:

1. to everybody, after a store is answered, with the version the answer names
   (`includes`): one the store made, the file's after a write was merged, or
   the file's as it was;
2. to everybody, after a `pull` has taken in what waited, with the version that
   answer names;
3. to one page, each time it has been brought up to the document (after the
   answer to its first sync message, in the `beforeSync` hook), with the last
   version known.

The backend names the newest version that a document has which has all that
was stored and every update in the same answer: what the file says, or what the
oldest waiting write replaced. It is said only when no write is known here that
is not made in the document yet, whatever the backend lists, and not after an
update that could not be read. The same version is not said twice in a row to
everybody. The newest answer's word stands, also when it names an older version
because the backend's database was put back.

## What a save costs

The backend tells this service of every save (`pull`). For a file somebody has
open that is one question to the backend (what waits, answered with the stored
document too) and one store of the whole document, a second after the last
thing typed, however many saves came in that second. A store that was under way
when the save came finds the save waiting, and is followed by one more. A write
from outside costs one question more (where it goes) and one store more.

One pull of a document is under way at a time, and at most one more follows it,
for everybody who asked meanwhile. A pull the backend didn't answer is made
again by itself, later each time, and the document counts as unstored until its
store is made. Being told is only a hint: every 30 seconds the backend is asked
which documents wait or are owed a store, and each is pulled, open or not.

A text file has no size limit here. A very large one is in memory for as long as
somebody has it open, with a copy for each write from outside while that is merged.
The whole of it is encoded and sent at each store, at least every five seconds while
people type. What was typed and deleted in it is never trimmed.

## When its text is what the file says

What it stores becomes a version when the file still has this document, the store
is newer than the last (`revision`), nobody is typing (`quiet`), nothing waits that
it hasn't got, and the text isn't what the file says already. It need not have seen
the file's newest version, as a person's save must. That version has no author, and
the origin `merge` (`hold_document` in `backend/wsfs/service.py`).

## A write from outside

The tutor, a program or a restore writes a file through the backend alone, and
the file says so at once. If the file has a document, the write then waits at
the backend as a row beside what browsers handed in, and the backend tells this
service (`pull`). Nothing is asked of this service to write a file, so nothing
fails or is unsure when it is away.

For each write that waits, the oldest first (`#mergeAll` in `documents.ts`):

1. The document is tidied, and in one moment its text is taken and a copy of it
   made, which has a client id of its own.
2. The backend is asked where the writer's change goes in that text
   (`POST /internal/merge`, with the two versions the write lies between). It
   answers edits, which are made in the copy.
3. The copy, with all the document says by then, is stored naming the write
   (`wrote`), never as `quiet`. The backend lets the write go in the step that
   stores it.
4. Only when that is answered is the copy's difference made in the document
   people have open. Then it is stored as ever, which makes a version if the
   text says more than the writer wrote.

So before step 3 nobody has the write's characters, and after it the stored
document does. A process that dies before it leaves the write waiting for the
next one, and one that dies after it loads a document that has it. If the
answer to step 3 is lost, the same copy is stored again, naming the write
again, which the backend takes whether or not it had the first.

What people type meanwhile is stored as ever, and merges with the copy as
typing does. A store while a write waits doesn't ask for a version, as the
backend would make none. If the backend can't say where a write goes, it waits
for the next `pull` or the sweep every 30 seconds. If it says it can't read the
write any more (410), the write is let go by a store that names it, and the log
says so; the next quiet store then makes the file say what its document does.

## What to know of Hocuspocus 4.11

- A store that failed is not tried again until somebody types, and its document
  is put down, unstored, once the last person leaves. `documents.ts` does both
  otherwise.
- The store it makes when somebody has typed without a pause is the last one if
  they stop at that moment. `documents.ts` asks for one more.
- The browser's side doesn't ask again after it was refused, nor join again after
  `close`: call `provider.authenticate()`. It is closed as its token runs out
  (`token-expired`), so that somebody who may no longer type is found out.
- The browser's side is told that something is "synced" once it is in this
  service's memory, not once it is stored.
