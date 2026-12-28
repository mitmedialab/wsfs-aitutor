# wsfs-aitutor

> **_Workspace (`ws`) filesystem (`fs`) with an embedded AI tutor (`aitutor`)_**

> I.e., somewhere students can do their work (meaning pre-configured files with built-in editors for rendering structured data and general purpose computing tools like browser-side python execution), with their work saved and versioned in a distributed-like file system, and their whole system is visible to an AI tutor

## Concepts

Every term, its behavior and how it relates to the rest is in
[CONCEPTS.md](CONCEPTS.md). In short:

- **Users** sign in through an outside provider (GitHub, Microsoft, any
  OpenID Connect provider), an LTI launch from an LMS, or, for AI agents, a
  token an admin issued ([AGENT-LOGIN.md](AGENT-LOGIN.md)).
- **Courses** have people enrolled as students, assistants or instructors;
  the last two, and platform admins, are the course's staff.
- **Activities** are the pieces of work in a course. Each
  opens to students at its release: a date, a time and a time zone, set by
  the course's staff, who may open it at any time.
- **Workspaces** are file systems with full history. Each is one of five
  kinds, belonging to its scope:
  - a student's work in an activity;
  - a course's files;
  - an activity's files;
  - the tutor's notes on one student in one activity;
  - what tutors remember about one student across a course.

  A student's work can be shared: others join it and edit it together, or
  read it when the owner makes it read-only for them.
- **The tutor** sees what the student sees: their files, under the same
  names, with the course's, the activity's and its own folders mounted
  beside them (`/course`, `/activity`, `/tutor`, `/memory`). It writes
  freely only in its own folders. A change to the student's files is a
  suggestion they apply, unless they let it change them without asking.
  There is one tutor, whatever is open. How it teaches is the course's and
  the activity's to say, in files of theirs (`TUTOR.md`, by default). What it
  may do (change the work, keep notes, run code, which model answers) is a
  set of switches per course and per activity ([TUTOR.md](TUTOR.md)).
- **Settings are files.** A course's and an activity's settings are a
  `settings.json` in their files, edited as a form, versioned like any
  file, and applied by the app when a version is valid
  ([FILESYSTEMS.md](FILESYSTEMS.md#settingsjson)).

## Quick start

You need Docker with Compose v2, Node 24 with npm, git and bash. Linux and
macOS work as they are; on Windows, use WSL 2 or the devcontainer in
`.devcontainer/`.

```bash
git clone <this repository's URL> wsfs-aitutor
cd wsfs-aitutor
cp backend/.env.example backend/.env
(cd frontend && npm ci)
./dev.sh
```

The first run builds the backend's images, which takes a few minutes. Once
both sides are up, open <http://localhost:5173/login>. That one address is the
whole app: the frontend's dev server passes `/backend` through to the API on
port 8001.

**Signing in.** On a fresh clone no sign-in provider is configured. In
development the page lists the seeded people below: click one to be signed in
as them, or type any other email (it becomes a new user). There is no password.
Only a backend with `ENVIRONMENT=development` offers this; anywhere else the
page shows only the configured providers. Signing in lands on your courses
(`/app/`); the account menu at the top right of a workspace, and the site root,
say who is signed in and sign out.

| Email                  | Who                                                                               |
| ---------------------- | --------------------------------------------------------------------------------- |
| `admin@example.edu`    | a platform admin, and the course's instructor: `/admin` lists what they manage    |
| `student1@example.edu` | a student in "Intro to Programming"                                               |
| `student2@example.edu` | another student in it                                                             |

**Working.** Open <http://localhost:5173/app/?activity=week-1-python> or
`?activity=week-1-cpp`. Edit `main.py` or `main.cpp`, run it (Python, C++,
Go and Rust all run in the browser: make a `.go` or `.rs` file to try them), close the tab and come back: your work and its
history are kept.

**The tutor** needs one model provider's key. Put it in `backend/.env`
(`CLAUDE_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY` or `OPENROUTER_API_KEY`)
and restart `./dev.sh`. Without one, the tutor panel answers that it isn't set
up. With several, the first in `.env.example`'s order answers unless
`TUTOR_MODEL` names another.

**Typing together** goes through the documents' host, a small Node service in
[`hocuspocus/`](hocuspocus/README.md) that `./dev.sh` starts beside the backend.
It does nothing else: files, their versions and who may open them are the
backend's, which works without it. There is nothing to set up: open the same file
in two tabs, and each shows what the other types, and their caret. [COLLABORATION.md](COLLABORATION.md) says how
it works, and what people see when it is away.

**Stopping.** Ctrl-C stops both sides. `./dev.sh down` also stops the
containers. The database is kept for next time.

### If something goes wrong

- **Postgres fails with "permission denied"** when it first starts. Its data
  folder is on file sharing whose owners it can't set, which happens with
  some VM and container mounts. Keep it in a Docker volume instead:
  `AI_TUTOR_DB_DATA=ai_tutor_db ./dev.sh`. The devcontainer sets this for
  you.
- **A port is already in use** (5173, 8001, 5556 or 1234). Stop
  whatever holds it. For all but 5173 you can instead start a separate stack,
  whose backend, database and documents' host get ports of their own:
  `./dev.sh --id demo`. A clone inside `.worktrees/` gets its own stack
  automatically. The frontend's port, 5173, is fixed.
- **The dev form does nothing.** Check `ENVIRONMENT=development` in
  `backend/.env`.

## What is where

| Path                        | What                                                                                                   |
| --------------------------- | ------------------------------------------------------------------------------------------------------ |
| `backend/wsfs/`             | the workspace filesystem: files, history, and each open file's document as bytes ([SYNCING.md](SYNCING.md) for how typed text is kept) |
| `hocuspocus/`               | the documents' host: merges what people type in one file and sends it to each other ([hocuspocus/README.md](hocuspocus/README.md), [COLLABORATION.md](COLLABORATION.md)) |
| `backend/routes/filesystems.py` | every file system and who may read or write it: work, course, activity, the tutor's ([FILESYSTEMS.md](FILESYSTEMS.md)) |
| `backend/routes/workspace/guest_links.py` | sharing one workspace with somebody who has no account, where an activity allows it ([FILESYSTEMS.md](FILESYSTEMS.md#sharing-a-persons-work)) |
| `backend/llms/tutor/`       | the tutor: providers, prompts, tools ([TUTOR.md](TUTOR.md))                                             |
| `backend/routes/`           | the HTTP API, sign-in included                                                                          |
| `backend/routes/agent_login.py` | AI agents signing in to a running server, when it allows ([AGENT-LOGIN.md](AGENT-LOGIN.md))       |
| `backend/lti/`              | launching from a course in an LMS, LTI 1.3 ([LTI.md](LTI.md))                                           |
| `backend/database/`         | tables and migrations                                                                                   |
| `frontend/src/lib/wsfs/`    | the browser's side of the filesystem: the queue of saves, and what a closed page leaves ([SYNCING.md](SYNCING.md)) |
| `frontend/src/lib/workspace/` | the workspace page: file tree, editors, shared rooms ([SYNCING.md](SYNCING.md)), run                 |
| `frontend/src/routes/app/platform/` | the two pages about the workspace itself, one for students and one for staff setting up the tutor: change them with what they describe |
| `frontend/src/lib/editors/` | one folder per editor: code, notebook, whiteboard, and the structured ones ([editors/README.md](frontend/src/lib/editors/README.md)) |
| `frontend/src/lib/call/`    | a call beside a shared workspace, through Zoom's Video SDK; optional (`backend/routes/call.py`)       |
| `frontend/src/lib/addons/`  | the add-on seam, with two examples ([ADDONS.md](ADDONS.md))                                             |
| `frontend/suede.*`          | small libraries vendored from their own repositories                                                    |
| `e2e/`                      | real-browser and many-client checks against a running stack ([e2e/README.md](e2e/README.md))           |
| `backend/cli/prod.sh`, `backend/docker/prod.compose.yml`, `backend/Caddyfile` | production: the backend, the documents' host, Postgres and Caddy on one host ([DEPLOY.md](DEPLOY.md)) |
| `tour/`                     | a contributor's tour: recordings of the app in use beside the code behind them, a stand-in model, and one-command demo states ([tour/README.md](tour/README.md)) |
| `scripts/`                  | the secret and personal-data scan every commit and push runs                                            |

[DEPLOY.md](DEPLOY.md) says how to run it for real people, on one host with
Docker. [THIRD_PARTY.md](THIRD_PARTY.md) lists what this depends on and what to
read before deploying.

## Tests

```bash
./backend/cli/test.sh             # the backend's tests, in containers of their own
(cd frontend && npm test)         # the frontend's
(cd frontend && npm run check)    # type-checking
(cd hocuspocus && npm ci && npm test)   # the documents' host's
```

While you work, run backend tests on a warm server instead: about half a
second a test, from the command line (`./backend/cli/quicktest.sh <test>`) or
from the editor. [backend/README.md](backend/README.md) says how.

`npm test` runs everything that doesn't need a browser. The rest run in a real
one: start the stack, then `(cd frontend && npm run report)`.

## Contributing

Install [gitleaks](https://github.com/gitleaks/gitleaks#installing), then run
this once after cloning:

```bash
scripts/install-hooks.sh
```

Every commit and push then runs `scripts/scan.sh`, which looks for keys,
tokens and personal data, and CI runs the same scan. This repository is public
and must never hold any of those. Test data, fixtures and examples are always
made up. If the scan flags something that is safe, add a line to
`scripts/scan-allow.txt` saying why, rather than going around the hooks.
