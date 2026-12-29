# Concepts

Every term the code uses for a thing in the system: what it is, how it behaves, and how it relates to the others. A term in **bold** is defined in this file. Where a term has a home in the code, it is named in `code`. The other documents go deeper:

- [FILESYSTEMS.md](FILESYSTEMS.md): workspaces and folders;
- [TUTOR.md](TUTOR.md): the tutor;
- [COLLABORATION.md](COLLABORATION.md): rooms;
- [LTI.md](LTI.md): launching from an LMS;
- [AGENT-LOGIN.md](AGENT-LOGIN.md): AI agents signing in;
- [ADDONS.md](ADDONS.md): add-ons.

## FAQ

### What does "workspace" mean?

A workspace is a [file system](./FILESYSTEMS.md) with history, one of five **kinds**, belonging to a **scope**. A student's work in an activity is one
workspace, and so is a course's shared files.

**Is a workspace only meaningful for a user?** No. Some kinds belong to a
person: a student's work, and the tutor's notes on them. Others belong to no
person at all: a course's files and an activity's files.

**Can a tutor have a workspace?** Yes, two kinds of them:

- a `tutor` workspace for each person in each workspace they ask in: their
  own work, or a classmate's they joined;
- a `memory` workspace for each person in each course.

The tutor writes in both, and in nothing else of its own accord.

**Would the tutor's workspace have different mounts?** Mounts are not part of
a workspace. They belong to a **view**: who is looking, at what, from where.
The same `course` workspace appears:

- as `/course` beside a student's work, when their tutor looks;
- as the root of the page, when staff open the course's files.

A workspace knows only its files and history. Which folders appear beside it,
and under what names, is decided each time somebody looks (`mounts_for`).

## People and courses

**User.** Somebody who signs in, identified by email.

- Signing in is through an outside provider: GitHub, Microsoft, or any
  OpenID Connect provider (`routes/auth.py`). Also by an **LTI launch**, or
  by an **agent login**.
- The email is stored as given.
- `User.platform_admin` makes a **platform admin**.

**Platform admin.** A user who may make courses and users, enroll people, and
staff every course. A platform admin makes another in the admin page's
"Create User" panel (`POST /admin/user/create`); the first is set in the
database.

**Course.** A class: its people (**enrollments**), its **activities**, its
own **course workspace**, and its **settings** (`/course/settings.json`):
its name and its **tutor settings** (`tutor_config`), which its activities'
hold over.

**Enrollment** (`CourseEnrollment`). One user in one course, with a **role**:

- `student`;
- `assistant` or `instructor`: **course staff**.

A user can be staff in one course and a student in another. Roles are read
from the database on every request (`routes/roles.py`), so a change holds
from the next request.

**Course staff** (`may_administer_course`). A course's assistants and
instructors, and platform admins. Staff:

- get the course's admin panels;
- open activities before their **release**;
- write the course's and its activities' files;
- may join any student's **work**.

**Activity** (`CourseActivity`). One piece of work in a course: a lab, a
reading, a problem set.

- Its **settings** are a file, `/activity/settings.json`: its name (unique
  in the course, exactly as written: the database holds every activity to
  it), its **slug** (unique everywhere), its **release**,
  peer-to-peer, guest links, its **starter files**, its **layout**, and its
  **tutor settings**, which hold over its course's. The file is applied to
  the activity's row (`workspace_config` and the rest) when a version of it
  is valid ([FILESYSTEMS.md](FILESYSTEMS.md#settingsjson)).
- Each student gets their own **work** workspace in it, and only one: the
  database holds every person to one per activity.

**Slug.** The short name in an activity's link (`?activity=week-1-python`),
in place of its encoded id. One link serves a whole class: each person who
opens `/app/?activity=<slug>` gets their own work in the activity, made the
first time they open it, so staff hand out a single URL for everyone. A slug
is unique across the platform, not only in its course, so a link never names
two activities.

**Release** (`released_at`, `time_zone`). When students may open an activity.

- Staff set it as a date, a time and an IANA time zone.
- It is stored as an instant, so it means the same moment wherever it is
  read.
- Before it, a student who opens the activity is told when it opens. Staff
  are never kept out.
- `timestamp`, which every table has, is only when the row was made.

**Block** (`ActivityRoleAccessBlock`, `ActivityUserAccessBlock`).
Keeps one role, or one user, out of one activity, whatever its release.

**Starter files.** Files in the activity's own files (`/activity`) that its
settings name, a file or a folder, which every workspace in the activity is
given once, at the same path, on its owner's next open.

- Each one given is recorded (`GivenStarterFile`), so a file added later
  still reaches existing workspaces.
- A file the student deleted or renamed is not given again.
- Changing a starter file changes no workspace that already has it.
- Other files in `/activity` (instructions, say) are given to nobody.
- Each may have a markdown file in `/activity` shown above it in the
  student's work (its `metadata`), and named to the tutor when the file is
  on screen ([FILESYSTEMS.md](FILESYSTEMS.md#settingsjson)).

**Layout** (`layout`). What a student sees in an activity: `full`, their
files and editors with the tutor beside them; `file_and_chat`, one starter
file (`layout_file`) with the tutor beside it, and the tutor may change only
that file; or `chat`, the tutor alone, across the whole page. Only a
student's own work is shaped this way: the activity's, the course's and the
tutor's files always open whole. A classmate who joins that work sees it
in the same layout. Course staff opening it see all of it (`full`), since
they came to see the work; in their own work they see the layout as a
student would. Somebody with no tutor (a guest, below) sees the layout
without it, as the server answers: `chat` is `full`, and `file_and_chat` is
the one file alone.

## Workspaces

**Workspace.** A file system with full history (**wsfs**), of one **kind**,
belonging to one **scope**. Every kind is the same underneath:

- the same entries, versions and history;
- the same editors and collaboration;
- the same routes to read and write.

Only who may read and write differs (`routes/filesystems.py`, `access_to`,
the one rule that decides it).

**Kind** (`WorkspaceKind`) and **scope**:

| kind       | scope: one per                 | writes                                   | reads                                              |
| ---------- | ------------------------------ | ---------------------------------------- | -------------------------------------------------- |
| `work`     | person × activity              | its owner; whoever **joined** it         | joined people, when it is **read-only** for others |
| `course`   | course                         | course staff                             | everyone enrolled                                  |
| `activity` | activity                       | course staff                             | everyone who may open the activity                 |
| `tutor`    | person × workspace they ask in | course staff; the tutor, for that person | that person                                        |
| `memory`   | person × course                | course staff; the tutor, for that person | that person                                        |

The `tutor` and `memory` kinds are the **tutor's folders**.

Everybody reads what their tutor reads: hiding a file from a person while
their tutor can repeat it would hide nothing. So course and activity files
are no place for an answer key, and the notes kept about a person are open
to that person.

**Work.** A student's own workspace in an activity: what they edit and run.
When somebody "opens an activity", they open their work in it. Its files'
paths are bare (`main.py`) for everyone.

**Sharing and joining** (`WorkspaceSubscription`). The owner of a work
workspace can give its link to others in the course.

- Someone who opens the link **joins** it: they edit it alongside the owner.
- Students may join one another's work only where the activity is
  peer-to-peer.
- The owner can make the workspace **read-only for others**: joined people
  then read but do not write: their editors take no typing.
- Course staff may join any student's work in their course.
- Everyone in it must still be able to open the activity, so leaving the
  course, or being blocked, ends it for them.

Somebody outside the course can come in only by a
[guest link](#sharing-without-an-account).

**Mount** (`llms/tutor/mounts.py`, `Mount`). A workspace shown as a folder
beside another, under a fixed path. Beside a student's work:

- `/course`;
- `/activity`;
- `/tutor`;
- `/memory`;
- `/activities/<slug>/{work,activity,tutor}` for each of the student's other
  activities, opened only when the tutor asks for them (**lazy**).

A mount is not stored anywhere: `mounts_for` works the list out each time,
from who is asking and what they may read.

**Learner** (`filesystems.learner`). The person whose learning the tutor's
notes beside a piece of work are about, and so whose `/tutor`, `/memory` and
`/activities` go with it:

- the person asking, in their own work or in a classmate's they joined;
- **the student, when course staff ask in a student's work.** Staff get the
  student's notes, read only, and the tutor is told it is answering staff.

The Files menu opens the same notes, so `/tutor` names one thing to the tutor
and to the person looking.

**View.** Who is looking at what, from where. A view is the work, plus the
mounts that person may read beside it. The tutor's view (`TutorView`) is the
student's view, at the moment of the question. The tutor and the student
name every file the same way: `main.py` for both, `/course/README.md` for
both. The Files menu shows each folder with that same name.

## The file system (wsfs)

**wsfs.** The workspace file system (`backend/wsfs/`,
`frontend/src/lib/wsfs/`). Every change is a transaction, kept for ever.

**Entry** (`Entry`). One file or folder's identity. Each of these is kept in
its own append-only log, one row per change:

- its name;
- its parent;
- whether it is deleted;
- its content.

Nothing is overwritten: the current state is the newest row of each.

**Version.** One row in one of those logs. A file's versions are its content
rows (`TextContent`, `BlobContent`). Each says:

- who wrote it (`user_id`), or nobody, if it was merged from what several people
  typed;
- what it was made for (`origin`): a pause in the typing, a run, a question to
  the tutor, a restore, a merge and so on
  ([SYNCING.md](SYNCING.md#where-a-version-came-from));
- when;
- its size.

A version is what one client could see at that moment: a person's screen, a
whole text that somebody or something wrote, or what the documents' host had
merged.

Text is stored as the change from the version before; `reconstruct` gives
any version's whole text. The tutor's `file_history` lists a file's versions,
and its `read_file` can read any one of them.

**Transaction.** One change to one property of one entry: create, rename,
move, write, delete or bring back.

- The client mints its id, which is also the version token the next change
  must present.
- Applied, a transaction takes the next **position** in the workspace's one
  ordered stream.
- That stream is what every open tab follows (`GET
  /wsfs/workspaces/{id}/stream`). Beside the changes, it says where the files the app acts on stand, as each is
  checked ([FILESYSTEMS.md](FILESYSTEMS.md#files-the-app-acts-on)).

**Refusal** (`refusals.py`). A transaction the server declined, kept with
what it would have written, so nothing anyone typed is lost. The usual reason
is that somebody else changed the same thing first.

**Draft.** A write the client asks to have recorded, not applied (`draft:
true`, `Refusal.NOT_SHARED`): what an editor was showing when its file was
deleted, became bytes or got another document. It is kept beside the refusals.

**Save.** What somebody's screen said of a file they have open, at one moment:
the exact text, kept to the letter whatever others typed meanwhile. It becomes
what the file says if they had seen the file's newest version, and nothing that
was written from outside waits to be merged. Otherwise it is kept beside the
file, and still reads back by its id.

**Snapshot.** The versions of the files a person had on screen when they did
something: asking the tutor a question, or running code. It lets the tutor
read exactly what they saw, whoever had typed it, even after the files have
changed. It may name a save that the server hasn't received. Then that is what is
said, until the save arrives.

**Document** (`wsfs/documents.py`, [SYNCING.md](SYNCING.md)). The Yjs document of
one text file, which an editor is bound to. Each browser with the file open has it,
and the database keeps it as bytes beside the file's versions. Where people typed
at once, what it says once they pause is the file's next version, with the origin
`merge` and no author.

**Documents' host** ([`hocuspocus/`](hocuspocus/README.md)). The service that every
browser with a file open is connected to. It controls live collaboration only: it
merges what people type, and hands the document to the backend. The files, their
versions and who may open them are wsfs's, and wsfs works without it.

**Room** ([COLLABORATION.md](COLLABORATION.md)). Where the documents' host serves one
file's document, so that what each person types, and their carets, reach the others
at once.

## Working in a workspace

**Editor** (`frontend/src/lib/editors/`). What opens a file, chosen by its
extension:

- code, and any other text (Monaco), with a preview beside a Markdown file
  (`.md`);
- notebook;
- whiteboard (`.board`);
- the structured editors: cards, beat, circuit, molecule, reading, matrix,
  and the JSON tree (`.tree.json`).

See [editors/README.md](frontend/src/lib/editors/README.md).

**Structured document.** A file a structured editor opens, for the JSON in it,
which the editor draws. The tutor reads and changes it by JSON path. A whiteboard
is one too, read as the list of its items. [TUTOR.md](TUTOR.md) and the tutor's
tools (`edit_document`) call it a document for short. It is not the file's
**document**, which every text file that people type in has.

**Run.** Running a program in the browser: Python (Pyodide,
`lib/kernels/python`), or C, C++, Go or Rust (`cpp`, `go` and `rust` beside it).
The file system is mounted as the kernel's home folder. Runs are recorded with
their output, so the tutor can read what a run printed (`read_run_output`).

**Add-on** ([ADDONS.md](ADDONS.md)). Something a deployment plugs into the
workspace page without changing the core.

**Call** (`lib/call/`, `routes/call.py`). A video call beside a shared
workspace, through Zoom's Video SDK. It is optional, and off without keys.

## The tutor

**Tutor** ([TUTOR.md](TUTOR.md)). The AI assistant beside a person's work.
It answers in a **conversation**, using **tools**.

**One tutor** (`llms/tutor/briefing.py`). There is one tutor, whatever is
on screen. Each question is briefed in the same order: what every tutor is, its
**kits**, what it may do to the student's work, how to teach (the
**instructions**), and who is asking. What is on screen decides only which
kits. How the tutor behaves is the course's and the activity's to set, never
the editor's.

**Kit** (`llms/tutor/kit.py`). A few paragraphs and the tools that go with
them, given to a question because of what is on screen or what the tutor
may do:
- the structured documents', when any is on screen, a whiteboard
  among them;
- the workspace's (reading files, offering changes);
- its own Python's (`run_python`), when it runs code;
- the folders' (`/course`, `/activity`, and `/tutor` and `/memory` when it
  keeps notes).

A kit says what its tools do, and never how to teach.

**Instructions.** How the tutor teaches, written by staff as files, which
the settings list in order (`instructions`): an activity's list replaces its
course's, and with neither it is `/course/TUTOR.md` then
`/activity/TUTOR.md`. Later files hold where they differ. With nothing from
the course's files, the default (hint first) comes first. They are read as the asker
could read them: students can open both, and a guest cannot.

**Who the tutor answers** (`answers`, `routes/tutor_settings.py`). The
course's own people: enrolled in it in any role, or a platform admin.
Somebody a guest link let in from outside the course has no tutor: the
workspace's load says so (`tutor: false`), and their page has no chat. A
question they send anyway is refused, with no model asked.

**Tutor settings** (`TutorConfig`, `routes/tutor_settings.py`). The switches
for how the tutor behaves, and the words its chat shows, set for a course
and for an activity, the activity's over the course's over the default,
one setting at a time:
- **changes**: `never`, `offer` (always a card), or `offer_or_apply` (the
  default: a card, or made at once if the student allows);
- **notes**: whether it keeps `/tutor` and `/memory`;
- **runs code**: whether it may run Python of its own;
- **model** and **thinking levels**. Only staff may name another model;
- **the chat's words**: the empty chat's title and the line under it, and
  the question box's hint (`chat_title`, `chat_description`,
  `chat_placeholder`).

**Conversation.** One person's questions and the tutor's answers in one
workspace, kept on the server. Each question carries:

- the question;
- the **snapshot**;
- every file on screen, each panel of a split dock included, with what each
  editor shows of its file (the lines in view, the cursor, a selection),
  which one is focused, and which are open in tabs behind;
- for each structured document on screen, a line saying what it is and
  how big, and a picture of it, stored as a blob and named by its hash;
- small structured documents, whiteboards among them, whole, within one budget for them
  all, and the pictures of whiteboards with handwriting on them.

The files themselves are not sent, and neither is a large structured document's
content, nor any other picture. The tutor reads what it needs with its tools, as
it all was when the question was asked: `read_file` for a file (an image file
comes back as the picture) or a structured document (with `picture: true`, the
picture too). See [TUTOR.md](TUTOR.md#what-a-question-carries).

**Tool.** Something the tutor can do while answering. There are two kinds:

- A **server tool** runs on the server:
  - `list_files`, `read_file` (any version), `search_files`;
  - `file_history`, `read_run_output`;
  - `write_file`, `edit_file`, `delete_file` (in its own folders only).
- A **browser tool** runs in the person's tab:
  - `run_python`, `run_file`;
  - `propose_edit`, `create_file`, `show_lines`;
  - `view_document`, `edit_document`, on the structured document their `file_path`
    names.

A browser tool's result comes back to the server, and then to the model.

**Preparer, finisher** (`rounds.py`). A server step around a browser tool.
`run_file` uses both:

- the **preparer** gathers every folder's files and sends them with the call;
- the **finisher** keeps what the run wrote in the tutor's folders.

**The tutor's folders.** `/tutor` and `/memory`, which are the `tutor` and
`memory` workspaces.

- The tutor writes there freely: notes, scripts, and its **progress files**.
- The student reads them, and cannot write them.

**Progress file.** Where the tutor keeps how a student is doing:

- `/tutor/progress.md`, for this activity;
- `/memory/progress.md`, across the course.

The tutor edits each in place, so the file's versions are the story of the
student's progress, and `file_history` reads that story back.

**Changes to the student's files.** The student's files are theirs to write.

- When the tutor changes code or a document, the change is a card
  with Apply and Dismiss. Nothing changes until the student presses Apply
  (`ProposedChange`, `ProposedAction`). What they pressed is kept with the
  conversation, so a reload shows each card as they left it.
- Where the activity's **tutor settings** allow it (`offer_or_apply`), a
  student who would rather the tutor just did it switches on "let the tutor
  change my files without asking". The switch is kept in their browser
  (`consent.svelte.ts`). Where they say `offer`, there is no switch; where
  they say `never`, the tutor is given no tool that changes the work.
- With the switch on, the same changes are made at once, each one step to
  undo, and the tutor is told which happened.

**Code mode** (`run_file`). The tutor runs one of its own Python files with
every folder it can read in place, at the same paths it knows them by:

- the student's files at the root;
- `/course`, `/activity`, `/tutor` and `/memory` beside them.

Anything the run writes in `/tutor` or `/memory` is kept. A change anywhere
else is reported and thrown away.

**Workspace config** (`workspace_config`). Per activity: whether the tutor
answers, whether guest links may be made, its starter files, its layout, and its
**tutor settings**.

## Getting in

**LTI launch** ([LTI.md](LTI.md)). Opening an activity from a course in an
LMS (Canvas, Moodle, …) by LTI 1.3. The LMS vouches for the person, and the
launch signs them in and enrolls them.

**Agent login** ([AGENT-LOGIN.md](AGENT-LOGIN.md)). An AI agent signing in to
a running server with a token an admin issued, as a user the token names.
It is off unless the server allows it.

## Sharing without an account

**Guest link** (`routes/workspace/guest_links.py`). A link that lets
somebody into one student's work without an account. It is for a
researcher who wants a participant in a session, sharing the student's
files, whiteboard and call, without their email.

- **Allowing it.** Staff switch on `guest_links` in the activity's
  settings. It is off by default.
- **Making it.** The owner makes the link in the Share panel. It is
  `/app/guest/#<secret>`, with the secret in the part of the address a
  browser never sends. Only a hash of the secret is stored, and there is one
  link per workspace.
- **Opening it.** Somebody signed in comes in as themselves. Anybody else
  becomes a **guest**.
- **How long it lasts.** A link holds only while the activity allows guest
  links and the owner may still be in the workspace: a link lends its
  owner's standing, and ends with it.
- **Ending it.** Turning the link off, or turning `guest_links` off for the
  activity, removes everybody who came in by it. It also moves the call to a
  new session.
- **Limits.** At most 30 people per workspace come in by link.

**Guest** (`User.guest`). An account made for whoever opens a guest link with
no session.

- Its email is made up and receives no mail (`guest-…@guest.invalid`), so
  every write still has a real user behind it.
- It is enrolled nowhere and cannot be enrolled.
- It reaches only the one workspace: no course, no other workspace, no admin
  route, and no tutor's folders. It has no tutor, nor has anybody else from
  outside the course who came by a link: no chat on their page, and the
  layout without the tutor.
- The app shows it as "Guest", never by the made-up email.
- Its account and what it wrote are kept, as the session's data.

**Work needs the course.** Holding a subscription is not enough to be in
someone's work. Owner and joiners alike must also be able to open the
activity:

- enrolled in its course;
- not blocked;
- for a student, after the release;
- for a student in another student's work, while the activity is peer-to-peer.

A subscription made by a guest link is the one exception.
