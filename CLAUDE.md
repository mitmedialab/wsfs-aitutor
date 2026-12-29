# Notes for agents

## This repository is public

Anything committed here, on any branch, is published once pushed. Never
commit keys, tokens, `.env` files or real people's data. Every fixture, seed
and example is made up (people at `example.edu`). Install the hooks once per
clone (`scripts/install-hooks.sh`, which needs gitleaks). Every commit and
push then runs `scripts/scan.sh`. Never go around it with `--no-verify`. If
it flags something safe, add a line to `scripts/scan-allow.txt` saying why.

## Where to start

- [README.md](README.md): running the app, signing in as the seeded people,
  and where the code lives.
- [CONCEPTS.md](CONCEPTS.md): courses, activities, workspaces and roles.
- [FILESYSTEMS.md](FILESYSTEMS.md): the file systems beside a person's work,
  and who may read or write each.
- [SYNCING.md](SYNCING.md): how typing gets from an editor to the database and
  to other screens, and what must stay true of it. Read it before changing
  `documents.py`, `internal_documents.py`, `host.py`, `service.py`, `merge.py`,
  `records.py`, `spent.py`, `refusals.py`, `reconstruct.py`,
  `hocuspocus/src/`, `room.svelte.ts`, `room-store.ts`, `rooms.ts`,
  `seed.ts`, `snapshot.ts`, `snapshots.ts`, `writes.ts`, `rescue.ts`,
  `outbox.ts` or `override.ts`.
- [TUTOR.md](TUTOR.md): the tutor's providers, prompt, tools and settings.
- [e2e/DRIVING-THE-APP.md](e2e/DRIVING-THE-APP.md): read it before driving
  the app in a browser. The traps that cost an afternoon are written down
  there.

A course's and an activity's settings live in files: `/course/settings.json`
and `/activity/settings.json`. Saving a valid file applies it to the
database (`backend/routes/settings_files.py`). Change a setting's schema
there, not only in the tables.

## Running and testing

```bash
./dev.sh                                  # the app at http://localhost:5173/login
./backend/cli/test.sh                     # the backend's whole suite, in containers
./backend/cli/quicktest.sh <file>::<test> # one backend test on a warm server
(cd backend && poetry run pyright -p ../pyrightconfig.json)  # the backend's type check
(cd frontend && npm test)                 # the frontend's unit tests
(cd frontend && npm run check)            # type-checking
(cd hocuspocus && npm test)               # the documents' host's tests (npm run check: its types)
node e2e/browser/<script>.mjs             # one browser check against a running stack
```

[backend/README.md](backend/README.md) covers the backend's tests.
[e2e/README.md](e2e/README.md) says what each browser script checks. The
ones that ask the tutor something need a model key in `backend/.env`, and a
fresh clone has none. Production (`backend/cli/prod.sh` and the scripts beside
it) is in [DEPLOY.md](DEPLOY.md): change those scripts and that page together.

- **Worktrees.** Work on a branch in `.worktrees/<name>`. Each worktree's
  stack, and its `test.sh` run, gets its own containers named by the folder
  (`backend/cli/instance.sh`). The frontend's port, 5173, is fixed, so only
  one stack's frontend can run at a time. `./dev.sh down` stops only this
  worktree's stack.
- **Remove a worktree once it is merged.** Each holds its own `node_modules`.
  With many of them, an editor watching the folder runs the machine out of
  file watchers, and vite and vitest then fail with `ENOSPC`.
- **Don't run `test.sh` while a browser script runs.** Chrome abandons page
  loads when Docker makes or removes a network, which every `test.sh` run
  does.
- **Don't edit `frontend/src/lib/client/`.** It is generated from the
  backend's OpenAPI. Change the backend, then run `npm run api` in
  `frontend/`.
- **Migrations.** Write them with `./backend/cli/generate-migration.sh
  --message "..."`. The history starts at `initial`;
  [backend/README.md](backend/README.md#migrations) says how to write one and
  how to recreate a dev database made before it.
- **Vendored libraries.** `frontend/suede.*` are vendored with git-subrepo.
  Only `suede.schemer` is changed here, and its README lists how it differs
  from upstream.

## Changing things

Docs change in the same commit as the code they describe. The table under
"What is where" in the README says which doc covers what. A commit's subject
is a sentence that says what is now true, for example "Every course and
activity has its settings file from startup; layouts shape a student's work
only".

## Spelling

Write American English everywhere: docs, comments, docstrings, identifiers,
test names, UI text and commit messages. For example: enroll, enrolls,
enrollment (enrolled and enrolling are the same in both); color; behavior;
neighbor; honor; center; gray; canceled; labeled; license (the noun too);
catalog; judgment; math; analyze; and -ize, not -ise (recognize, authorize,
normalize, organization).

Leave a name that belongs to someone else as it is spelled: `aria-labelledby`
(HTML), Python's `asyncio.CancelledError`, FastAPI's `dependant`, tldraw's
`"grey"` color, dockview's `--dv-tab-group-color-grey` and
`createDismissableLayer`, Monaco's `vscodeApiInitialised`, and Shiki's
`andromeeda` theme.
