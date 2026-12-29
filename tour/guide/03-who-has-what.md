# Three parts, and who decides what
<!-- nav: Who has what -->

Syncing is three programs that keep out of each other's way. This chapter is the map: what each one is for, what it stores, and everything that passes between them. The chapters after it follow one thing at a time along that map. [SYNCING.md](SYNCING.md) is the same ground as rules, each with the test that fails without it.

<div class="map" aria-label="The three parts of syncing, and what goes between them">
<div class="browser"><b>The page</b><span>One Yjs document in memory for each open file, with a copy in IndexedDB. The outbox, in IndexedDB. Notes left by pages that closed, in localStorage. Pyodide runs here.</span></div>
<div class="arrow">to wsfs, over HTTP: saves, writes, snapshots, runs; back: answers, and a stream of every version &nbsp;·&nbsp; to the host, over a websocket: keystrokes and carets, both ways</div>
<div class="api"><b>wsfs</b><span>In the backend, <code>backend/wsfs/</code>. The files: making, renaming, moving, deleting them; every version; snapshots; who may open what. It says what a file says.</span></div>
<div class="yjs"><b>The documents' host</b><span><code>hocuspocus/</code>, one Node process. Merges what people type in one file and sends it on. Keeps nothing on disk.</span></div>
<div class="arrow">host to wsfs: load, store, merge, waiting &nbsp;·&nbsp; wsfs to host: pull, close</div>
<div class="db"><b>Postgres</b><span>Behind wsfs only. The host never touches it.</span></div>
</div>

Five words are used the same way from here on:

- A **version** is one row in a file's log: the whole text at one moment, under the id of the transaction that made it. The newest one is what **the file says**.
- A file's **document** is the Yjs document that people type in. It has an identity for every character, which a text has not. A file gets one when somebody first types in it.
- A **save** is a text sent by an editor, with the characters that go with it.
- A **write from outside** is a text sent by anything that has no document: the tutor, a program, a restore.
- **The host** is the documents' host. It has nothing to do with `host` in the wsfs code's older comments, which means "the app that wsfs is mounted in".

## Who decides

| Question | Who decides | Where |
| --- | --- | --- |
| What files are there, and what are they called? | wsfs | `service.py` |
| What does the file say? | wsfs: its newest version | `service.py`, `_apply_save`, `_apply_write`, `hold_document` |
| What did this student have on screen? | their own page: its save, kept to the letter | `room-store.ts`, `snapshot.ts` |
| Where does each typed character go among the others? | Yjs, the same way in the host and in every page | `hocuspocus/src/documents.ts` |
| May this person open, or change, this file? | wsfs, which signs a token | `routes/collaboration.py` |
| Which document has the file? | wsfs, by name | `documents.py` |

The host is **one more client**. It may keep a working state in the backend, so that it can stop at any moment. It submits texts, and wsfs makes versions of them under a rule of the host's own. It never says that a version exists, never changes one, and is never asked what one said. If it is away, files still open, save, run and show their history. What stops is seeing each other's typing at once.

The backend, for its part, **never reads a document**. It has no Yjs. It stores the bytes, and the text that the host says they make. The module says so in its first line:

```snippet
file: backend/wsfs/documents.py
from: """Each file's Yjs document, kept as bytes that nobody here reads.
to: IT ENDS when bytes are written over the text.
```

A name is worth pausing on. **A document is named for the version it began at**, and begins as that version's text. So anybody who has the text and the name can begin the same document, with nobody to ask. [Opening a file](#opening) shows how. The host knows it as a **room**, which is the file's id and the document's name:

```snippet
file: backend/wsfs/host.py
from: def name_room(
to: def read_room(
```

## What each one stores

**The page** stores what it would hate to lose if it were closed now. None of it is the truth about a file. It is what this person has that nobody else may have yet.

| Where | What | Written by |
| --- | --- | --- |
| memory | the `Y.Doc` of each open file | the editor, the host, the backend's answers |
| IndexedDB | a copy of each of those, by person, file and document | `collaborator.ts` |
| IndexedDB | the outbox: every request not answered yet, and its text | `outbox.ts`, `bytes.ts` |
| localStorage | a note of what a page had still to save as it closed | `stash.ts` |

**The host** stores nothing. Its container has no volume. It holds the open documents in memory and gives them to the backend: a second after the last key, and at least every five seconds while people type on.

**wsfs** stores everything else, in Postgres. The tables a save or a merge touches:

| Table | What a row is |
| --- | --- |
| `wsfs_text_content` | one version of a file's text: its id, its author (or none), its origin, and what changed since the one before |
| `wsfs_blob_content` | the same for bytes: a hash |
| `wsfs_text_cache` | a file's newest text, whole, so that reading it folds nothing |
| `wsfs_heads` | what each file is now: its name, its folder, its newest version |
| `wsfs_refused_text_content` | a text that is not a version: a save **kept beside the file**, a draft, or a save that was refused, and why |
| `wsfs_documents` | the file's document: its name, its state as bytes, and what the host owes it |
| `wsfs_document_updates` | what the document has yet to be given: characters that a save brought, or a write from outside |
| `wsfs_snapshots`, `wsfs_snapshot_differences` | what was on one person's screen when they ran or asked |

Two of those are the seam between the versions and the live typing. Here is the first, whole:

```snippet
file: backend/wsfs/models.py
from: class FileDocument(name_table("documents"), table=True):
to: __table_args__
mark: state: bytes | None
mark: owed_since: datetime | None
mark: loader: ID | None
```

And the second. One table for both kinds of thing that wait, so that "does anything wait?" is one question:

```snippet
file: backend/wsfs/models.py
from: class DocumentUpdate(name_table("document_updates"), table=True):
to: __table_args__
mark: key: ID
mark: kind: Waiting
```

Both, and the end of the four tables that served the old hosted service, are in one migration, `backend/alembic/versions/0001_documents_a_file_people_type_in_has_its_document.py`. Read its docstring before you run it on a database that matters:

```snippet
file: backend/alembic/versions/0001_documents_a_file_people_type_in_has_its_document.py
from: `wsfs_documents` holds each one as the documents' host last stored it
to: Going back leaves the rooms where they are
mark: which rules 5 and 7 of
```

## What crosses each line

Everything. If you find a message that isn't here, the table is wrong.

**Between a page and wsfs** (HTTP, through `/backend`):

| Request | For |
| --- | --- |
| `POST /wsfs/workspaces/{id}/transactions` | every change, and every snapshot and run |
| `POST /wsfs/workspaces/{id}/initialize` | on opening and on each reconnect: the outbox goes up, the workspace comes down |
| `GET /wsfs/workspaces/{id}/stream` | server-sent events: each version as it is made, and which document the file has |
| `POST /wsfs/workspaces/{id}/documents/{file}` | the file's document, for a page that opens a file or can't reach the host |
| `GET /collaboration/token?room=…` | where the host is, and a token for one room |

**Between a page and the host** (one websocket for a workspace, `/collaboration`):

| Message | From | For |
| --- | --- | --- |
| Yjs sync and updates | both | the characters |
| awareness | both | who is here, carets |
| `{"includes": "<version>"}` | host | "what I have sent you has every character of this version" ([A save](#a-save)) |
| a close, with a reason | host | `token-expired`, `access-changed`, `document-over` |

**Between wsfs and the host** (HTTP inside the deployment, with a secret that both have):

| Request | From | For |
| --- | --- | --- |
| `GET /internal/documents/{file}/{document}?loader=…` | host | load a document and claim it |
| the same without `loader` | host | what waits for it by now |
| `PUT /internal/documents/{file}/{document}` | host | store it; the answer is what still waits |
| `GET /internal/documents/waiting` | host | which documents it owes a look, every 30 seconds |
| `POST /internal/merge` | host | where does this write from outside go in the text as it is now? |
| `POST /documents/{room}/pull` | wsfs | "come and look at this one" |
| `POST /documents/{room}/close` | wsfs | disconnect one person, or everybody |

Notice which way the dependence runs. The two calls that wsfs makes are **hints**: nothing waits for them, and nothing is lost if they don't arrive. What has to happen is written in a row, in the transaction that made it necessary, and the host asks for those rows until there are none:

```snippet
file: backend/wsfs/host.py
from: class Errands:
to: def __init__(self, host: IHost
```

```snippet
file: backend/wsfs/documents.py
from: WHAT THE HOST OWES A DOCUMENT is a fact here
to: Everything here that writes is asked in a transaction
```

## Who may come in

A page shows the host a **token** for one room. The backend signs it, once it has found that this person may open that file, and says in it whether they may type:

```snippet
file: backend/routes/collaboration.py
from: async def get_collaboration_token(
to: return CollaborationToken(url=url, token=
mark: may_enter(user_id, room)
```

The host checks the signature and the date itself, and asks nobody. So people can join again while the backend restarts:

```snippet
file: hocuspocus/src/documents.ts
from: onAuthenticate: async (
to: onLoadDocument:
mark: readToken(secret, token, documentName)
mark: connectionConfig.readOnly = !pass.write;
mark: "token-expired"
```

A token lasts ten minutes. Then the host closes that person's connection, and their page asks for another. The page keeps its document meanwhile, and nobody sees it happen. When access is taken away the backend also tells the host at once (`close`), which only makes it sooner.

## One process

There is **one host, and it must stay one** ([hocuspocus/README.md](hocuspocus/README.md)). Two of them would each hold a copy of the same document. People on one would not see what people on the other type. Worse, each would take the document back from the other as it stores ([the `loader`](#outside-writes)), and a host that takes one back takes in what waits and not the other's state. So a store by one could replace a state that has more, until some page brought the difference back. A deploy stops the old host before it starts the new one, for this reason.

wsfs has no such rule. Its changes to a workspace are made one at a time by a lock in Postgres ([Saving](#saving)), so two backend processes are safe.
