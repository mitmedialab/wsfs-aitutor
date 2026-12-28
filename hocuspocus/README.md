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
npm test                  # a few seconds
AFTERNOONS=200 npm test   # with more afternoons at random (test/afternoons.test.ts)
npm run check             # types
```

They have real browsers' code (`@hocuspocus/provider`) and a small model of the
backend (`FakeBackend` in [`test/people.ts`](test/people.ts)).

## How it is doing

`GET /health` answers without being asked who asks: `documents` open and
`connections` to them, how many documents say something the backend was not
given yet (`unstored`), and for how many seconds the oldest of those has
(`oldestUnstoredSeconds`). While people type that is a few seconds. One that
grows is a document whose storing fails: the log says why. `health.sh` shows
these and `alert.sh` tells somebody ([DEPLOY.md](../DEPLOY.md)).

## What a save costs

The backend tells this service of every save (`pull`). For a file somebody has
open that is one question to the backend (what waits, answered with the stored
document too) and one store of the whole document, a second after the last
thing typed, however many saves came in that second. A store that was under way
when the save came finds the save waiting, and is followed by one more. A write
from outside costs one question more (where it goes) and one store more.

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
