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
| `work` | its owner, and whoever joined it, while each may open its activity; whoever came by a guest link, while the activity allows them | whoever joined it, when the owner made it read-only for others |
| `course` | course staff | everyone enrolled in the course |
| `activity` | course staff | everyone who may open the activity (its date, blocks) |
| `tutor` | course staff; the tutor, for the person asking | the person it is for, while enrolled in the course |
| `memory` | course staff; the tutor, for the person asking | the person it is for, while enrolled in the course |

"Course staff" is `roles.may_administer_course`: the course's assistants and
instructors, and platform admins.

**Work needs the course, not just a subscription.** "Its owner, and whoever
joined it" means somebody holding a `WorkspaceSubscription` who is also a
platform admin or passes `roles.require_may_open` for the activity: enrolled
in its course, not blocked from it, and, for a student, once it has opened.
Somebody taken out of the course or blocked from the activity loses the
workspace from their next request, its owner included. The one exception is
a subscription made by a guest link (below).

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

## Sharing a person's work

Only `work` is shared. There are two ways in, and both end in a
`WorkspaceSubscription`, which is what `access` reads.

**With the course (the ordinary link).** The Share button gives the owner a
link to their workspace (`/app/?activity=…&user=…`). Opening it joins
(`POST /workspace/subscribe`) only somebody who may open the activity
(enrolled in its course in any role, not blocked, the activity open to
them) or a platform admin. In an activity without peer-to-peer sharing a
student may join only staff's workspaces, and staff may join anybody's. The
link itself grants nothing: it reaches people in the course, and the panel
says so.

**Without an account (a guest link).** Where an activity's staff switch on
`guest_links` in its workspace config (the admin panel's "Workspace
settings"), the owner may also make a guest link (`POST
/workspace/guest-link`). It is for a researcher who wants somebody in for a
session, on the files, the whiteboard and a call, without asking for their
email. The link is `/app/guest/#<secret>`: 32 random bytes in the fragment,
which no server sees; only its SHA-256 is stored
(`workspaces.guest_link_hash`). There is one link per workspace; making a
new one replaces the old, and the old URL stops working.

Opening it (`POST /workspace/guest-link/redeem`) lets in:

- somebody signed in, as themselves, whether or not they are in the course,
  blocked from the activity, or kept out by its peer-to-peer rule: the link
  is the permission, and the admin form's description of the switch says
  so;
- anybody else, as a **guest**: an account (`users.guest`) with a made-up
  address that cannot receive mail (`guest-…@guest.invalid`), signed in by
  the same refresh cookie as any sign-in. Every write a guest makes carries
  a real user id, as anybody's does.

Either way the subscription is marked `by_guest_link`. That mark is the only
thing that lets somebody into work without being in the course, and it lets
them into that one workspace and nothing else, for as long as the activity
allows guest links and the owner may still be in the workspace: a link
lends its owner's standing, so taking the owner out of the course or
blocking them ends it. A guest is enrolled nowhere and cannot be enrolled,
made a platform admin, or signed in to from an LMS, so every other door
refuses them: other workspaces, course and activity files, course lists,
the admin pages, making or sharing a workspace. A test calls every route as
a guest to keep it so (`backend/routes/__tests__/guest_links.py`). Opening
the workspace, somebody who came by a guest link is not told the owner's
email or the activity's description (the tutor's instructions). A guest has
the tutor panel where the activity has the tutor, with no folders beside
the workspace, because they may open none, and without the activity's
instructions.

**Turning it off.** The owner's "Turn off" (`DELETE /workspace/guest-link`)
deletes every subscription the link made, and ends the session of every
guest left with nowhere to be (their `refresh_token_version` moves on). An
owner who has lost the workspace may still turn their link off. Switching
`guest_links` off for the activity does the same to every link in it, in
the same transaction, and `access` stops honouring guest-link subscriptions
there from the next request. Somebody who loses the workspace also loses:

- its file stream, at the stream's next heartbeat (15 seconds);
- its call: while a link is live the call's session name carries a digest
  of it, so turning it off or making a new one moves everybody still
  allowed to a new session. A guest's call signature lasts 30 minutes, the
  least Zoom allows. Somebody already in the call stays in that session
  until they leave;
- its live rooms, when the room token already handed out expires
  ([COLLABORATION.md](COLLABORATION.md)).

**Limits, and what is kept.** At most 30 people may be in one workspace by
guest link; a guest who signs out gives their place back (nothing can sign
them in again), and turning the link off and making a new one starts the
count again. There is no other rate limit: anybody holding a live link can
make guests up to that cap. A guest's account is never deleted, nor what
they wrote, because the sessions they took part in are research data; it is
simply never signed in to again.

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
  - opening each kind;
  - work lost by leaving the course, or before a student's activity opens.
- `backend/routes/__tests__/roles.py`: who may join a shared workspace.
- `backend/routes/__tests__/guest_links.py`: making, opening, replacing and
  turning off guest links, and every route called as a guest.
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
  links, and the guest link's URL.
- `frontend/src/routes/app/ShareWorkspace.svelte`: what each link says it
  reaches; making, copying and turning off a guest link.
