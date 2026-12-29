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
                        └─ learner ───────── tutor's notes   (the tutor's own files beside that work)
```

## Kinds

| `kind` | belongs to (its scope) | one per | made |
| --- | --- | --- | --- |
| `work` | `activity_id`, `user_id` | activity and person: `/workspace/default` makes it, one open at a time, and every route finds it by `filesystems.work_of` | on the person's first open |
| `course` | `course_id` | course | when somebody first opens it |
| `activity` | `activity_id` | activity | when somebody first opens it |
| `tutor` | `for_workspace_id` (the work), `user_id` (the learner: see below) | work and person | on the tutor's first write, or when opened |
| `memory` | `course_id`, `user_id` | course and person | on the tutor's first write, or when opened |

The database holds each kind to its scope. A check constraint
(`workspaces_scope_check`) lets each kind set its own scope columns and no
others. Partial unique indexes (`ix_workspaces_one_<kind>`) allow one per
scope, a person's work in an activity included. `routes/filesystems.ensure_workspace`
inserts with `ON CONFLICT DO NOTHING` and reads the row back, so two
requests that make the same one at once get the same workspace. A person's
first open makes their work under a lock, so a second open at the same
moment waits and finds it; were anything to pass the lock by, the insert
does nothing on the index, and both get the one there is. The model is
`backend/database/models/workspace.py`, and its migration is
`backend/alembic/versions/initial.py`.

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
| `activity` | course staff | everyone who may open the activity (its release, blocks) |
| `tutor` | course staff; the tutor, for the person asking | the person it is for, while enrolled in the course |
| `memory` | course staff; the tutor, for the person asking | the person it is for, while enrolled in the course |

"Course staff" is `roles.may_administer_course`: the course's assistants and
instructors, and platform admins.

**Work needs the course, not just a subscription.** "Its owner, and whoever
joined it" means somebody holding a `WorkspaceSubscription` who is also a
platform admin or passes `roles.require_may_open` for the activity: enrolled
in its course, not blocked from it, and, for a student, once it has opened.
A student in another student's work also needs the activity to be peer-to-peer:
when staff turn that off, classmates are out from their next request.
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
- the files upload answers `403`;
- a room token is read-only, and the documents' host takes in nothing that its
  holder types.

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
`guest_links` in its settings (`/activity/settings.json`), the owner may also make a guest link (`POST
/workspace/guest-link`). It is for a researcher who wants somebody in for a
session, on the files, the whiteboard and a call, without asking for their
email. The link is `/app/guest/#<secret>`: 32 random bytes in the fragment,
which no server sees; only its SHA-256 is stored
(`workspaces.guest_link_hash`). There is one link per workspace; making a
new one replaces the old, and the old URL stops working.

Opening it (`POST /workspace/guest-link/redeem`) lets in:

- somebody signed in, as themselves, whether or not they are in the course,
  blocked from the activity, or kept out by its peer-to-peer rule: the link
  is the permission, as the switch's description in the settings form says;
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
email. The tutor answers only the course's own people (`answers` in
`backend/routes/tutor_settings.py`), so anybody who came by a link from
outside the course has no tutor: the load says so (`tutor: false`), their
page has no chat, and the layout is the one without the tutor, with the
files in its room (`chat` is `full`, `file_and_chat` the one file alone). A
question sent anyway is refused, and no model is asked. They have no
folders beside the workspace either, because they may open none.

**Turning it off.** The owner's "Turn off" (`DELETE /workspace/guest-link`)
deletes every subscription the link made, and ends the session of every
guest left with nowhere to be (their `refresh_token_version` moves on). An
owner who has lost the workspace may still turn their link off. Switching
`guest_links` off for the activity does the same to every link in it, in
the same transaction, and `access` stops honoring guest-link subscriptions
there from the next request. Somebody who loses the workspace also loses:

- its file stream, at the stream's next heartbeat (15 seconds);
- its call: while a link is live the call's session name carries a digest
  of it, so turning it off or making a new one moves everybody still
  allowed to a new session. A guest's call signature lasts 30 minutes, the
  least Zoom allows. Somebody already in the call stays in that session
  until they leave;
- its live rooms, at the same heartbeat, and at the latest when the room token
  already handed out runs out
  ([COLLABORATION.md](COLLABORATION.md#rooms-and-who-may-join-one)).

**Limits, and what is kept.** At most 30 people may be in one workspace by
guest link; a guest who signs out gives their place back (nothing can sign
them in again), and turning the link off and making a new one starts the
count again. There is no other rate limit: anybody holding a live link can
make guests up to that cap. A guest's account is never deleted, nor what
they wrote, because the sessions they took part in are research data; it is
simply never signed in to again.

**Who saved what.** A file's history (the History dialog, `GET
/wsfs/workspaces/{id}/entries/{entry}/history`) names who saved each version
the workspace took, as the app shows a person: by email, a guest as "a
guest" (`PEOPLE` in `routes/watched.py`). A version merged from what several
people typed names nobody. An unsent write, a draft and a
refusal are always the reader's own and name nobody. Somebody who came by a
guest link is told nobody's name, as they are not told the owner's email
(`PEOPLE.tells`).

**Where a version came from.** Each version says what it was made for
(`Origin` in `backend/wsfs/models.py`), and the dialog shows it beside the
name in a word or two (`originLabels` in
`frontend/src/lib/workspace/versions.ts`;
[SYNCING.md](SYNCING.md#where-a-version-came-from) says who sets it): a pause in the typing, a run, a
question to the tutor, leaving the file, a whole file written, an earlier
version put back, the tutor, or a program. *Saved from the shared document* is
what a page found in the file's document and not in the file, typed by others or by
nobody known. It is by the person whose page saved it, who need not have typed any
of it. *Merged typing* is what several
people typed at once, put together. It was on nobody's screen when it was
made. What the tutor wrote is "for" a person, not "by"
them. Saves in a row count as one only if they were made for the same
reason, so a version somebody ran is always in the list. One from before
versions said this shows only its name.

**Looking at an old version changes nothing.** The dialog draws it in the
file's own editor, read-only and from a copy: nothing is written, nobody else
sees it, and the tutor goes on reading the file as it is now. It can be
compared with the file now, the version before it, or any other. Restoring it
is a new version, so the ones after it stay in the list.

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

## Bringing back what was deleted

Nothing deleted is gone. A deletion is one row in the entry's log, and so is
bringing it back (`contract.Undelete`): the file returns under its name, in
its folder, with its text and its whole history. Whoever may delete in a file
system may bring back, and the log says who did and when.

- **Nothing there now is written over.** If the name has been taken since,
  what comes back gets the next free one (`notes (2).md`), as a new file does.
- **A file whose folder is deleted too comes back at the top level.** Its
  folder can be brought back as well, before or after.
- **A folder brings back what was deleted with it**, and not what had been
  deleted from it before. That holds for a folder the tutor deleted from its
  notes too, because the app deletes a folder as a person does: one row, for
  the folder.

## Files the app acts on

Some files are settings the app acts on: a file the app names, at the root
of every workspace of one kind. A write to one sets off app code that makes
what it says true elsewhere, usually in a table, so no request has to read
the file. The file is the only place the thing is set; the table is a copy.
The mechanism is `backend/wsfs/watch.py`, and the app names its files in
`backend/routes/watched.py` (`WATCHES`), each as a `Watch`: the kind, the
name, its title ("Activity settings", what the file's tab says instead of its
name), a function from the file's text to the change, and the file's JSON
Schema when an editor can draw it as a form.

- **After the commit, never in it.** `WorkspaceController.submit` tells the
  watcher of each commit's events, inside the write lock, and the watcher
  only notes the workspace. A task outside the lock waits half a second for
  the writes to settle, then reads each watched file, and acts only when its
  version is not the one it last looked at. One check runs at a time per
  workspace. The write never waits on the check, and a check that fails
  can't undo the write.
- **All or nothing, per version.** A watch answers a list of problems, each
  a JSON pointer into the file and what is wrong there, and never raises.
  Any problem that `blocks` rolls back whatever the watch changed, and the
  version before stays in effect. So a table never holds half of one
  version. A problem that doesn't block is a note: the version takes effect
  and the note is shown.
- **Where it stands** is kept in `wsfs_watched_files`, one row per file: the
  version last looked at, the version in effect and since when, and the
  problems, which are the version last looked at's. `GET
  /wsfs/workspaces/{id}/watched` gives an editor all of it, with the file's
  current version, its title, its schema and the schema's hash, when the
  server last checked it, and for each version it names when it was saved
  and by whom (from the file's history; a person is shown by their email, a
  guest as "a guest": `PEOPLE` in `routes/watched.py`).
- **Told, not asked.** Each check that changes where a file stands is told to
  every page that has the workspace open, over its event stream (`GET
  /wsfs/workspaces/{id}/stream`): an `event: watched_state` beside the file events,
  holding the same state without the schema, only its hash. A stream also
  says where each watched file stands as it opens, after its replay, so a
  page that connects (or reconnects) after a change still has it. These have
  no position: they are sent as they come, and the client keeps, of two
  states of one file, the one checked later. A page whose schema's hash is
  no longer the one told asks the route again for it, as after a deploy that
  changed the settings.
- **At start**, `Watcher.reconcile` checks every workspace of each watched
  kind, so a write that committed while nothing was watching (a crash
  between the commit and the check) is caught up.
- **Pinned.** A watched file can't be deleted, renamed or moved
  (`Refusal.PINNED`), because its name at the root is how it is found. Its
  text can still be written.

**Editing one.** In the workspace, a file at the root that the watched list
names with a schema opens as a form drawn from that schema
(`frontend/src/lib/editors/settings/`), with its text beside it on request.
The list decides, not the name: a `settings.json` deeper in, or in a
workspace of another kind, is just text. The form writes into the file's
shared text through the JSON engine, one field's change as the smallest edit,
so it merges with whoever else is editing the file, in the form or in the
text. Its tab is called by the watch's title. Its top says whether the
version the file holds is in effect ("In effect since 3:42 PM, saved by
ada@example.edu"), or not yet and why; each problem is shown at its field,
its JSON pointer read as the form's path, and a problem at "" at the top.
While a newer version is being checked, the last check's problems stay,
faded, and say which version they are about. The page asks for the list
once; after that, the workspace's stream tells it each check, and the
version the file holds is the workspace's own view of it, so a save shows
as being checked the moment it lands. A file the person may not write is a
form they can read and not change.

### settings.json

A course's and an activity's settings are files the app acts on:
`/course/settings.json` and `/activity/settings.json`
(`backend/routes/settings_files.py`). Staff edit them like any other file,
and the editor draws them as a form from their schema.

- **Where staff find them.** In the workspace (`/app/?activity=…&files=course`
  or `files=activity`), and in the admin page, whose "Course settings and
  files" and "Activity settings and files" show those same files with
  `settings.json` open first, and what the tutor is told beside them. The
  admin page shows them in a frame of `/app/embed/`, which opens a course's or
  an activity's files and nothing around them, as `/app` does
  (`routes/app/OpenWorkspace.svelte`): a frame because the admin page's
  stylesheet and the workspace's share class names (`.menu`, `.input`,
  `.label`) that mean different things in each. An activity's layout is for
  its students' work; its own files are always shown whole. Somebody with
  no tutor there (a guest, above) sees the layout without it.
- **What is in them.** For a course: its name and its tutor settings. For an
  activity: its name, its link name (slug), when it opens (a wall-clock time
  and an IANA time zone), peer-to-peer, guest links, its starter files, its
  layout, and its tutor settings, with whether the tutor answers there. The
  tutor settings include the words its empty chat shows: `chat_title`,
  `chat_description` and `chat_placeholder`, the activity's over the
  course's over the defaults, each on its own ("Ask the tutor", "It can
  read your files in this activity.", "Ask a question…"; see
  [TUTOR.md](TUTOR.md#how-a-course-sets-its-tutor-up)).
- **What isn't.** Who is in the course, blocks, LTI and platform admins are
  about people, and stay in the admin page's panels.
- **One direction.** The file is projected into the course's or the
  activity's row, and nothing writes the row any other way. The admin routes
  that set one of these write the file (`settings_files.edit`): they check
  the change first, refuse it with the problems (422) if it would be refused,
  and otherwise write it and apply it before they answer.
- **What only the database can say** is checked at projection, with the
  schema: a name another activity in the course has, a link name any
  activity has, a model the server doesn't offer, a release that isn't a
  time. Any of them, and nothing of that version takes effect. The
  database has the last word on names and slugs: its unique constraints
  hold an activity's name to its course, compared exactly as written, a
  slug to the platform, and a course's name to the platform. A version
  whose check passed, but whose name or slug another write took a moment
  later, is refused by the database, with the same problem the check gives
  (`settings_files.UNIQUENESS_PROBLEMS`).
- **Paths** in the settings name files in `/course/` or `/activity/`. A
  path to a file that isn't there yet is a note, and skipped until it is
  there; the rest of the version takes effect.
- **The first file.** Making a course or an activity writes its file.
  One made before settings were files gets its file from its row at the
  next start (`settings_files.write_first_settings_files`), written as its course's
  first instructor (or its first assistant, or a platform admin, where it has none). Anything that sets one before then writes it first
  (`settings_files.ensure`).
- **Copying an activity** copies its `/activity` files, settings and all,
  and writes the copy's own name, release and link name into the copy's
  file.

**Starter files** are files in `/activity` that the activity's settings
name: `/activity/main.py`, or a folder and all of it, `/activity/data/`.
Each lands in a student's work at the same path, once
(`backend/routes/workspace/starter_files.py`). Which ones a workspace was
given is recorded by the file's entry in `/activity` (`GivenStarterFile`),
so a file staff rename there is not given again, and one deleted and made
again is.

`starter_files` is a list of objects, each a `path` and, if staff want
something shown above it, `metadata`: a markdown file in `/activity`.

```json
"starter_files": [
  { "path": "/activity/main.py", "metadata": "/activity/INSTRUCTIONS.md" },
  { "path": "/activity/data/" }
]
```

- **Above the file.** The workspace shows the metadata file's text in a
  panel above the starter file (`ProblemHeader.svelte`), above each file of
  a folder, but not above the metadata file itself. The text is read from
  `/activity` when the workspace is opened (`metadata_text` in
  `/workspace/default`'s answer), so an edit there shows at the next open.
  It goes by the starter file's path in the student's work
  (`frontend/src/lib/workspace/headers.ts`), so the file tree won't let the
  student rename, move or delete that file, or a folder it is in.
- **To the tutor.** When the starter file is on screen, the tutor is told
  the metadata file's path, not its text, and reads it if it needs to (see
  [TUTOR.md](TUTOR.md#what-a-question-carries)).
- **Checked like the other paths.** A metadata path outside `/activity/` is
  refused, and so is a folder. One that isn't there yet is a note: nothing
  is shown above the file until it is. The metadata file is given to nobody
  unless the settings name it as a starter file too.

**Pictures in a copied file.** A whiteboard's pictures and a notebook's
figures are not in the file. It names them by their SHA-256, and a workspace
may read the bytes it has a `LooseBlob` row for. When the server copies a file
into another workspace, a starter file or a file of a copied activity, it
copies the rows of the digests the file names (`carry_loose_blobs` in
`backend/wsfs/clone.py`). Only those, and only when it read the text itself
from a workspace that has the rows. Writing a digest into a file makes nothing
readable, whether a person, a client or the tutor writes it.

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
| `/activities/<slug>/work` | this person's work in another activity of the course | reads, when asked |
| `/activities/<slug>/activity` | that activity's files | reads, when asked |
| `/activities/<slug>/tutor` | the tutor's files beside that work | reads, when asked |

**The same names on both sides.** The student's own files are bare paths
(`main.py`), to them and to the tutor. Every other folder starts with a
slash, and the Files menu shows each folder with the same name the tutor
uses. When the tutor mentions `/course/README.md`, the student can find it.

**Whose notes: the learner** (`filesystems.learner`). `/tutor`, `/memory` and
`/activities` are about the person whose learning they are, and are theirs:
- in a person's own work, theirs, and their tutor writes them;
- in a shared workspace, each person asking has their own, as each has their
  own conversation;
- **course staff asking in a student's work get the student's, read only.**
  Staff are there about the student, and the notes they want are the
  student's. The listing tells the tutor it is answering staff, not the
  student, so it writes nothing, and a write is refused saying why. Before
  this, staff had notes of their own beside the student's work, which the
  tutor kept on the instructor as if they were a student.

The Files menu asks the same question (`/workspace/files`), so the `/tutor`
the tutor reads is the `/tutor` the person looking can open: staff get the
student's notes, a classmate their own beside the student's work. Naming
somebody else's work there is only for someone in it.

A question asked in an activity's own files has `/course` beside it. One
asked in the course's own files has nothing beside it. Neither has anything
to write.

A folder is there only if the asker may open it, by the table above. One
nobody has made yet reads as empty, and the tutor's first write makes it.

**Other activities, without filling the prompt.** `/activities` holds the
learner's other activities in the course, newest release first, up to 40.
Each is gated the same way as opening it, so an activity a student cannot
open yet is not there. Staff asking about a student see the student's notes
in each, but the student's work only where they are in it (shared and
joined): everybody reads what their tutor reads. The listing that goes with the question gives one line
per activity:
- its folder name: the slug, or the encoded id when it has none;
- its title;
- which of its three folders have anything in them.

Nothing else from those activities is read. Their folders are **lazy**: one
opens only when the tutor lists, reads or searches inside it. A glob that
starts with `/activities/<slug>/` opens that activity alone. So a course of
forty activities costs forty lines until the tutor wants one.

**What the model is told.** Every question that has folders gets the
folders' **kit** (`mounts.kit`, see [TUTOR.md](TUTOR.md#one-tutor)) among
the other system prompts. `FOLDERS_SYSTEM` says what each folder is for, and
to follow a `SKILL.md` when doing what it describes. Where the tutor keeps
notes, `NOTES_SYSTEM` adds:
- to keep **progress files**;
- how to write about a student: short, "(they said)", "(I saw)" or "(I
  think)", about learning only, an observation and never a rule, readable by
  the student.

**How to teach: the instruction files.** The course's and the activity's
settings list the files that say how the tutor teaches, by default
`/course/TUTOR.md` then `/activity/TUTOR.md`, written by staff like any other
file there. They are not listed with the folders: the tutor is told them
whole, among the system prompts, in the order listed (see
[TUTOR.md](TUTOR.md#how-a-course-sets-its-tutor-up)). Students may open both
folders, and so read them.

**Notes off.** A course or activity whose tutor settings turn notes off
(`notes`) has no `/tutor` or `/memory` beside the work, and so no progress
files and no `run_file`, and its Files menu leaves them out. Nothing is
deleted: what was written before is still there, at the same link.

The question itself carries a listing of the folders, headed by the date:
- the READMEs and the progress files are written out whole, while they fit
  in 8,000 characters;
- every other file gets one line: its front matter's `description:`, as an
  Agent Skill's `SKILL.md` gives one, or else its first line;
- `/activities` gets its line per activity.

The listing goes with the question, not the system prompt, so the start of
the prompt stays the same and a provider can serve it from its cache.

**Progress files.** The tutor keeps how the student is doing in two files:
- `/tutor/progress.md`, for this activity;
- `/memory/progress.md`, across the course.

Each has the date on its first line, then four sections:
- Working on;
- Can do;
- Still shaky;
- What helps.

The tutor edits these files in place, never by adding a new file per
session. So a progress file's versions are the story of the student's
progress, and `file_history` reads it back.

**Reading.** `list_files`, `read_file` and `search_files` read the folders
like the workspace, by the whole path (`/course/README.md`). A bare name is
only ever the student's own file. `course/README.md` without its slash is
the course's when the student has no such file. `list_files` takes a folder
to list (`/activities/lab-2/work`).

**History.** Every folder is an ordinary workspace, so every file in it has
versions.
- `file_history(path, before_version?)` lists a file's versions, newest
  first, numbered from 1 for the oldest. Each line says:
  - when it was written, relative to the question ("3 days before", with
    the date from 2 hours on);
  - who wrote it: "the student", "course staff", "someone else in the
    workspace", or, in the tutor's folders, "the tutor";
  - its size.

  It lists the newest 20, and `before_version` pages back.
- `read_file(path, version=N)` reads version N.

The student's own files have versions too, so the tutor can see how a
piece of work came to be.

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

**The student's files are theirs to write.** The tutor never writes them
itself. A change it wants is a card the student applies or dismisses:
- `propose_edit` and `create_file` for code;
- `edit_document` for a document, a whiteboard among them.

A student who would rather it just did it switches on "let the tutor change
my files without asking", in the chat's heading. The switch is kept in their
browser (`frontend/src/lib/tutor/consent.svelte.ts`). With it on, the same
changes are made at once, each one step to undo, and the tool's result tells
the tutor which happened.

**Code mode.** `run_file(path)` runs a Python file from `/tutor` in the
student's browser, with every folder the tutor can read in place.

1. The server fills in the call (`FolderWriter.prepare_run`, through the
   loop's `preparers` hook in `generations.py`). Each folder's text files are
   sent, up to 1 MB in all, in this order: `/tutor`, the student's files,
   `/memory`, `/activity`, `/course`. The call says which files were left
   out.
2. The browser lays them out in a fresh kernel of the run's own
   (`frontend/src/lib/tutor/scratch.ts`). The student's files are at the
   root, where their own kernel has them. Each folder is under
   `.folders/<name>`, with a link at `/course`, `/tutor` and so on. So the
   file runs at the same paths the tutor knows:
   - `from main import average` imports the student's file;
   - `open("/course/data.csv")` reads the course's.

   The student's modules win an import over the tutor's. A run is stopped
   after 90 seconds.
3. The browser compares the files after the run with those before. What
   changed in `/tutor` and `/memory` comes back with the result, and the
   server's finisher (`FolderWriter.finish_run`) writes it there, under the
   same limits as `write_file`. Changes anywhere else (the student's files,
   `/course`) are reported as not kept and thrown away. The kernel is
   disposed, so nothing else of a run is kept.
4. What it printed, whether it raised (with paths as the tutor knows them),
   what was kept, and its figures go back to the model. The figures show in
   the chat with "Add to board". The model's call is recorded as it made it
   (`{path}`), not with the files it was sent.

A result is what the student's browser reports. A student who forged one
could put text of their choosing into their own `/tutor` or `/memory`. That
is no more than they could get by telling the tutor what to write, and it
reaches nobody else's folders.

**Who wrote what.** The tutor's writes are recorded under the asker's id,
which is the learner's whenever it may write. The person may only read their
own `/tutor` and `/memory`, so a change there under their own id was made by
their tutor. `file_history` says so: the learner is "the student", staff
asking are "course staff (asking you now)", and other staff writes are
"course staff".

## Tests

- `backend/routes/__tests__/filesystems.py`:
  - each kind held to its scope, and made once when two make it at once;
  - who reads and writes, by role;
  - a reader refused at every door;
  - read-only room tokens;
  - opening each kind;
  - work lost by leaving the course, or before a student's activity opens.
- `backend/routes/__tests__/whose_notes.py`: a person's work found the same
  every time and made once by two opens at once; whose notes go with a
  person's work; the Files menu's route opening those same notes.
- `backend/routes/__tests__/workspace_share.py`: a classmate out once
  peer-to-peer is turned off.
- `backend/routes/__tests__/roles.py`: who may join a shared workspace.
- `backend/routes/__tests__/guest_links.py`: making, opening, replacing and
  turning off guest links, and every route called as a guest.
- `backend/wsfs/__tests__/watch.py`: a watched file's write taking effect
  after the commit, a version with problems changing nothing, the file
  pinned, other files and kinds setting nothing off, catching up at start,
  and the route.
- `backend/llms/tutor/__tests__/folders.py`:
  - the folders by where a question is asked and who asks, staff reading a
    student's notes and writing none;
  - reads across folders;
  - the write tools and their refusals;
  - folder deletes and concurrent edits;
  - what a run is sent;
  - the listing;
  - a question through the route with the vendor faked.
- `backend/llms/tutor/__tests__/folders.py` also: what a run writes kept
  only in the tutor's folders, a progress file's history, and another
  activity's folders opened only when asked for.
- `backend/llms/tutor/__tests__/tool_rounds.py`: the `preparers` hook, and a
  browser result finished on the server before the model hears it.
- `frontend/src/lib/tutor/scratch.ts`: the run's filesystem, the folder
  links, and what a run changed.
- `frontend/src/lib/tutor/code.svelte.ts`, `ProposedChange.svelte`,
  `ProposedAction.svelte`: changes offered, and made at once with consent.
- `e2e/browser/run-file.mjs`, `filesystems.mjs`, `tutor-code.mjs`,
  `tutor-documents.mjs`: the same in a real browser, the last three with a
  real model.
- `frontend/src/routes/app/FilesMenu.svelte` and `sharing.ts`: the menu's
  links, and the guest link's URL.
- `frontend/src/routes/app/ShareWorkspace.svelte`: what each link says it
  reaches; making, copying and turning off a guest link.
