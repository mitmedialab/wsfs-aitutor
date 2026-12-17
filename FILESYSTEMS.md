# File systems

A workspace is a file system that belongs to something. A person's work in
an activity is one. So are a course's own files, an activity's own files,
and the tutor's own files and notes. All five kinds are the same table
(`workspaces`) and the same file system (`backend/wsfs/`), with the same
history, live rooms, editors and tools. Only what a workspace belongs to,
and so who may read or write it, differs.

```
course ─────────────── course files          (staff write; everyone enrolled reads)
 │  └─ person ──────── memory                (notes every tutor of this person keeps in the course)
 │
 └─ activity ───────── activity files        (staff write; whoever may open the activity reads)
     └─ person ─────── work                  (what exists today: the person's own workspace)
                        └─ person asking ─── tutor's notes   (the tutor's own files beside that work)
```

## Kinds

| `kind` | belongs to (its scope) | one per | made |
| --- | --- | --- | --- |
| `work` | `course_event_id`, `user_id` | as before: a person may have several | as before |
| `course` | `course_id` | course | when somebody first opens it |
| `activity` | `course_event_id` | activity | when somebody first opens it |
| `tutor` | `for_workspace_id` (the work), `user_id` (the person asking) | work and person | on the tutor's first write, or when opened |
| `memory` | `course_id`, `user_id` | course and person | on the tutor's first write, or when opened |

The database holds each kind to its scope. A check constraint
(`workspaces_scope_check`) lets each kind set its own scope columns and no
others. Partial unique indexes (`ix_workspaces_one_<kind>`) allow one per
scope. `routes/filesystems.made` inserts with `ON CONFLICT DO NOTHING` and
reads the row back, so two requests that make the same one at once get the
same workspace. The model is `backend/database/models/workspace.py` and the
migration is `backend/alembic/versions/workspace_kinds.py`.

Every existing workspace is `work`. Its scope columns kept their names, so
nothing that reads a person's work changed. Routes that only make sense for
work refuse the other kinds with a 400: share, join, make read-only, and
"my default workspace".

## Who may read and write

`routes/filesystems.access` answers `write`, `read` or nothing, from the
database on every request. Every way in asks it: the wsfs routes, the live
rooms, the tutor.

| kind | writes | reads |
| --- | --- | --- |
| `work` | its owner, and whoever joined it | whoever joined it, when the owner made it read-only for others |
| `course` | course staff | everyone enrolled in the course |
| `activity` | course staff | everyone who may open the activity (its release, blocks) |
| `tutor` | course staff; the tutor, for the person asking | the person it is for |
| `memory` | course staff; the tutor, for the person asking | the person it is for |

"Course staff" is `roles.may_administer_course`: the course's assistants and
instructors, and platform admins.

**Everybody reads what their tutor reads.** A person can get their tutor to
repeat anything it can read. Hiding a file from the person while showing it
to their tutor would hide nothing. So a student reads the course's and the
activity's files, and every note kept about them. Course files are no place
for an answer key, and notes are open to the person they are about.

**Read-only is enforced on the server.** Somebody who may only read is
refused every change, at every door:

- a transaction is answered `409` with `this workspace is read-only for you`
  (`Refusal.READ_ONLY`), and recorded like any refusal;
- an outbox replayed on `initialize` is refused the same way;
- the files upload and a room's stored text and updates answer `403`;
- a room token is read-only: Liveblocks `room:read` with presence, Y-Sweet
  `read-only`.

This also closes the old gap: a joined workspace its owner made read-only
for others used to be read-only only in the browser.

## Opening one

`GET /workspace/files?kind=course|activity|tutor|memory&activity=…` opens the
file system of that kind for the activity named. It takes `user=…` for
staff opening a person's notes, and `course=…` for a course's files without
an activity. Access is checked before anything is made. The answer has the
same shape as opening your work, plus `kind`, `title` and `readonly`.

In the app it is `/app?activity=…&files=course` (or `activity`, `tutor`,
`memory`, and `&user=…` for staff). The **Files** menu in the header links
to each, and to the work they go with (`FilesMenu.svelte`). Each opens in
the ordinary workspace: editors, history, the tutor panel. A person who may
only read gets it read-only.

## The tutor's folders

A question to the tutor reads the workspace it was asked in. Beside it are
the other file systems the asker may open, at paths that start with a
slash (`backend/llms/tutor/mounts.py`):

| path | is | the tutor |
| --- | --- | --- |
| `/course` | the course's files | reads |
| `/activity` | this activity's files | reads |
| `/tutor` | its own files beside this person's work here | reads, writes, runs |
| `/memory` | notes every tutor of this person keeps across the course | reads, writes |

`/tutor` and `/memory` are the asker's, whoever owns the workspace. In a
shared workspace each person's questions have their own, as each has their
own conversation. A question asked in an activity's own files has `/course`
beside it. One asked in the course's own files has nothing beside it.
Neither has anything to write.

A folder is there only if the asker may open it, by the table above. One
nobody has made yet reads as empty, and the tutor's first write makes it.

**What the model is told.** Every question that has folders gets
`FOLDERS_SYSTEM` after the other system prompts. It says what each folder is
for, to follow a `SKILL.md` when doing what it describes, to keep notes in
`/tutor/notes.md` and `/memory/README.md`, and how to write a note: short,
dated, "(they said)", "(I saw)" or "(I think)", about learning only, an
observation and never a rule, readable by the student. The question itself
carries a listing of the folders, headed by the date, so notes are dated
correctly:

- the READMEs and the tutor's own `.md` notes are written out whole, while
  they fit in 8,000 characters;
- every other file gets one line: its front matter's `description:`, as an
  Agent Skill's `SKILL.md` gives one, or else its first line.

The listing goes with the question, not the system prompt, so the start of
the prompt stays the same and a provider can serve it from its cache.

**Reading.** `list_files`, `read_file` and `search_files` read the folders
like the workspace, by the whole path (`/course/README.md`). A bare name is
only ever the student's own file. `course/README.md` without its slash is
the course's when the student has no such file.

**Writing.** These tools run on the server, on the asker's behalf:

| tool | does |
| --- | --- |
| `write_file(path, content)` | writes a file under `/tutor` or `/memory` whole; folders along the way are made |
| `edit_file(path, old_text, new_text)` | replaces text that is in the file exactly once |
| `delete_file(path)` | deletes a file, or a folder and everything in it |

They write in process (`wsfs.main.revise` and `remove`), through the same
controller, rules and live rooms as anybody's typing. A person reading their
notes sees them change. `revise` reads and writes in one unit of work in
the workspace's controller. Two edits that come at once both land, and an
edit always edits what it read. Limits:

- 20,000 characters a file;
- 60 files a folder;
- never outside `/tutor` and `/memory`.

Each refusal tells the model why.

**Running.** `run_file(path)` runs a Python file from `/tutor` in the
tutor's own Pyodide kernel, in the student's browser. The server fills in
the call (`Desk.prepare_run`, through the loop's `prepared` hook in
`tutor.py`). The browser is sent the tutor's files and a copy of the
student's text files as this question reads them, up to 1 MB with the
tutor's first. It is told which files were left out. The file runs as if
dropped into the student's workspace: the kernel holds a copy of their
files where their own kernel has them, with the tutor's laid over them
(`frontend/src/lib/tutor/scratch.ts`). So `from main import average`
works, and so does importing another of the tutor's files. A tutor's file
with the same path as one of theirs is used instead, and the result says
so. Each run gets a kernel of its own, disposed afterwards, so nothing a
run does is kept: not in the student's files, not in `/tutor`, not for
the next run. A run is stopped after 90 seconds. What it printed, whether it
raised, and its figures go back to the model, and the figures show in the
chat with "Add to board". The model's call is recorded as it made it
(`{path}`), not with the files it was sent.

**Who wrote what.** The tutor's writes are recorded under the asker's id. The
person may only read their own `/tutor` and `/memory`, so a change there
under their own id was made by their tutor. Staff writes are under staff's.

## Tests

- `backend/routes/__tests__/filesystems.py`:
  - each kind held to its scope, and made once when two make it at once;
  - who reads and writes, by role;
  - a reader refused at every door;
  - read-only room tokens;
  - opening each kind.
- `backend/llms/tutor/__tests__/folders.py`:
  - the folders by where a question is asked and who asks;
  - reads across folders;
  - the write tools and their refusals;
  - folder deletes and concurrent edits;
  - what a run is sent;
  - the listing;
  - a question through the route with the vendor faked.
- `backend/llms/tutor/__tests__/tool_rounds.py`: the `prepared` hook.
- `frontend/src/lib/tutor/scratch.ts`: the run's filesystem.
- `frontend/src/routes/app/FilesMenu.svelte` and `sharing.ts`: the menu's
  links.
