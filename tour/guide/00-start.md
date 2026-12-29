# Get the tour's stack running
<!-- nav: Start -->

Everything in this guide was recorded against a stack you can start with one command. It's the ordinary development stack (`./dev.sh`): the frontend, the backend with its database, and the **documents' host**, a small Node service that people type together through, as in production ([DEPLOY.md](DEPLOY.md)). One thing is changed. The tutor's model is a **stand-in**, and so is the fast model that guesses what each question will need: one small local server that answers the Anthropic Messages API from a script. So the demos cost nothing, need no key, and play out the same way every time.

```run
tour/demo.sh up                  # the stack (id "tour"), the stand-in, the tour's course and lab
tour/demo.sh state               # lists the places you can drop into
tour/demo.sh state student       # a fresh student in the lab: prints a link that signs you in
```

Open the printed link and you are that student, in the lab the videos use. `tour/demo.sh state teacher` and `tour/demo.sh state admin` do the same for the other two people in this guide. Give each person their own private window, or the sign-ins replace each other. When you're done, `tour/demo.sh down` stops everything and keeps the data. A database kept from before the migrations were rewritten won't start: `TOUR_ID=another tour/demo.sh up` gives you a new, empty one.

> **What `up` needs:** Docker, Node 24, and Python 3 (the stand-in uses the standard library only). For the backend's warm test server you also need the backend's venv, made once with `(cd backend && POETRY_VIRTUALENVS_IN_PROJECT=true poetry install --with test)`.

## What `up` does

`demo.sh` is short and worth reading. Its `up` starts the stand-in, then `./dev.sh` with one compose file laid over the dev one:

```snippet
file: tour/demo.sh
from:     up)
to:         ;;
mark: DEV_COMPOSE_OVERRIDE
```

That compose file points the backend's Claude provider at the stand-in, for the tutor and for the decider ([What the tutor sees](#what-it-sees)). Nothing in `backend/.env` is read or changed.

```snippet
file: tour/stand-in-model/compose.yml
from: services:
```

`backend/cli/dev.sh` picks it up through `DEV_COMPOSE_OVERRIDE`. That's how to lay anything of your own over the dev stack, such as a local S3 or a different model endpoint:

```snippet
file: backend/cli/dev.sh
from: # ONE MORE COMPOSE FILE
to: up --build
```

## Signing in without a password

Development has a route that signs anybody in by email and lands them on a page. It makes the user first if they are new. Every link `demo.sh state` prints is one of these, and so is every e2e script's sign-in:

```snippet
file: backend/routes/dev.py
from: @router.get("/session", operation_id="dev.session")
to: return response
```

The tour's own scripts use the same route from Node, with no browser at all. They trade the cookie for a token exactly as the app's client does:

```snippet
file: tour/lib/api.mjs
from: export const as = async (email) => {
to: const call = async
```

## The tour's world

`tour/lib/world.mjs` makes the course, its teacher and the lab "Lab 1: Averages" through the admin API, the way an admin would. It's idempotent, so run it as often as you like. The lab's `stats.py` divides by `len(numbers)`, and Section C has no scores, which is the crash every video starts from:

```snippet
file: tour/lib/world.mjs
from: export const ensureWorld = async () => {
to: return { admin
```

## The stand-in model

`tour/stand-in-model/server.py` speaks the Anthropic Messages API, streaming included. It answers from `script.json`. Each scenario matches the question by a regular expression and plays one round per model turn. A round is a few words and at most one tool call. So when the tutor reads a file, the backend really read it. When a card says Apply, the browser tool really ran. Only the words are canned.

```snippet
file: tour/stand-in-model/script.json
from: "example": "Why does my program crash?"
to: ]
```

To try a question of your own, add a scenario and ask it. The script is read again on every request, so no restart is needed. A tool the question was not offered is skipped, which keeps one script working across activities that offer different tools. To talk to a real model instead, stop the tour's stack and run `./dev.sh` with a real `CLAUDE_API_KEY` in `backend/.env`.

## In what order to read this

The first two chapters follow one student through a run and a save, and are the place to begin. After that the guide is in three parts:

| Chapters | What | If you want |
| --- | --- | --- |
| [Who has what](#who-has-what) to [Opening a file](#opening) | how typing gets from a key to other screens and to the database | to understand syncing. Read them in order: the first defines the words that the others use |
| [When things go wrong](#failures) to [Known limits](#limits) | failures, History, running it, the tests, what it doesn't do | to judge it. Each stands by itself |
| [The tutor](#tutor) to the end | the tutor, structured files, sharing, the teacher's and admin's pages, adding a feature, shipping | to work on that part. In any order |

If you know the app and have come for what is new in syncing, read [Who has what](#who-has-what) first, then [Known limits](#limits), and then the chapters between them.

## Where things are

| Path | What |
| --- | --- |
| `backend/wsfs/` | the workspace file system: every file, every version, each open file's document as bytes |
| `hocuspocus/` | the documents' host: merges what people type in one file, and sends it to each other |
| `backend/routes/` | the HTTP API: workspaces, settings files, sign-in, admin |
| `backend/llms/tutor/` | the tutor: the question route, the briefing, the tool loop, the server tools |
| `backend/database/` | tables (SQLModel) and Alembic migrations |
| `frontend/src/routes/app/` | the workspace page a student opens |
| `frontend/src/routes/(admin)/admin/` | the admin page and its panels |
| `frontend/src/lib/wsfs/` | the browser's side of the file system: outbox, transport, sync loop |
| `frontend/src/lib/workspace/` | file tree, editors' frame, the runner |
| `frontend/src/lib/tutor/` | the chat, and the tools the browser carries out |
| `e2e/browser/` | real-browser checks against a running stack |
| `tour/` | this guide: the stand-in, the states, the recordings, the build |

The repository's own docs go deeper on each part, and this guide links into them as it goes. They are [CONCEPTS.md](CONCEPTS.md) (people, courses, workspaces), [FILESYSTEMS.md](FILESYSTEMS.md), [TUTOR.md](TUTOR.md), [COLLABORATION.md](COLLABORATION.md), [SYNCING.md](SYNCING.md), [hocuspocus/README.md](hocuspocus/README.md) and [DEPLOY.md](DEPLOY.md).
