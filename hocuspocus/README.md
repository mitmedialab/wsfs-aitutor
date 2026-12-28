# The service that files are edited together through

A small Node service around [Hocuspocus](https://tiptap.dev/docs/hocuspocus),
which merges what people type in one file and sends it to each other. It
listens on one port, for browsers (a websocket) and for the backend (HTTP).

It keeps nothing on a disk. The backend keeps each file's document, as bytes
that it can't read, and hands them out again. If this service stops, people type
on, and their browsers bring back whatever it had not handed over.
[SYNCING.md](../SYNCING.md) has the whole of it.

| File | What it does |
|---|---|
| [`src/main.ts`](src/main.ts) | Reads the settings, starts, and on SIGTERM stores everything first. |
| [`src/server.ts`](src/server.ts) | The port: browsers' sockets, and what the backend may ask. |
| [`src/documents.ts`](src/documents.ts) | The open documents: loading, storing, trying again, a write from outside. |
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
when the save came finds the save waiting, and is followed by one more.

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
