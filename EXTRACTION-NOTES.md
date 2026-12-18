# Extraction notes

How this repository was made from the private app it comes from, and everything a
reviewer should know about where it differs from the brief that specified it.

The source was taken at one pinned commit, by `git archive`, from an allowlist of
paths. No history came across. Every commit here passes `scripts/scan.sh`.

## How it was made

1. `git archive` of the brief's allowlist at the pinned commit, into a private staging
   repository that was never pushed anywhere.
2. The research code was pruned there, one step per commit, with the source's tests
   run after each step.
3. Each finished part was brought into this repository as a snapshot of staging's
   tree, never as staging's history. Staging's first commit is the raw archive, so
   its history still holds the code that was pruned.

Every fixture, seed and example is made up: the seed is one course, "Intro to
Programming", with a Python and a C++ activity, an admin and two students at
`example.edu`.

## Decisions the owner made

| Question | Answer |
|---|---|
| License | MIT |
| The whiteboard, which uses tldraw 3.x (watermark in production without a tldraw license key) | Ships enabled |
| The vendored test libraries `suede.sweater-vest` and `suede.nests` | Vendored as they are, with their `.gitrepo` files. `suede.schemer` (JSON Schema forms, for the settings editor) is vendored the same way, after the extraction, and may be changed here: its `README.md` lists how it differs from upstream |
| The owner's `.devcontainer/devcontainer.json`, already on `main` | Clean the current file; its history stays |
| Where a role lives (after the extraction) | On the course enrollment: student, assistant or instructor. Platform admin is the only thing that's global. See "Roles belong to a course" |
| Roles from an LTI launch | None: a launch enrolls a student, and staff are enrolled in the admin panels |
| What an agent's session may not do | Sign the person out, or say who is a platform admin; it may share a workspace |
| Small caches of database values | Removed: each request reads the database (see "No caches of database rows") |
| Room names | No generation in them; rooms of files saved under another service needn't follow (nothing is in production yet) |
| Liveblocks | Kept working: the owner moves to a Y-Sweet server of their own later |

## Files taken from the source beyond the allowlist

Each was read before it was added. All come from the same pinned commit.

| File | Why |
|---|---|
| `backend/database/models/__init__.py`, `all.py`, `relationships.py` | the model registry and the association tables that kept models import |
| `backend/database/models/__tests__/` (`__init__`, `fixture`, `relationships`, `utils`) | the models' own tests and their fixtures |
| `backend/database/utils.py` | table-listing helpers the dev routes and tests use |
| `backend/__tests__/timestamp.py` | the test of the timestamp helpers kept models use |
| `backend/.gitignore` | the backend's ignores, with research paths taken out |
| `backend/routes/desmos.py` | the Desmos proxy, now optional (see below) |
| `backend/routes/tutor_availability.py` | answers "the tutor is unavailable" when an activity has `tutor_enabled` off (since folded into `routes/tutor_settings.py`) |
| `backend/scripts/__init__.py`, `generate_openapi.py` | how `npm run api` writes `openapi.json` |
| `e2e/README.md`, `e2e/DRIVING-THE-APP.md` | how to run the e2e scripts, and how an agent drives the app |
| `e2e/browser/drive.mjs`, `e2e/browser/enroll.sh` | used by the other browser scripts to sign in and enroll |
| `backend/quicktest/`, `backend/cli/quicktest.sh`, `dev/vscode-backend-tests/` | asked for by the owner afterwards, to make running one backend test cheap (the brief left `quicktest/` out). See `backend/README.md` |

`README.md` and `.devcontainer/devcontainer.json` also exist in the source under the
same names. Neither was taken from it: both are the owner's own, already here.

## Left out for being unsure

- **`backend/database/credentials.py`** and its test: two password-hashing helpers
  that nothing imports. Leaving them out also dropped `bcrypt`.
- **The production deployment files** `backend/Caddyfile` and
  `backend/cli/deploy-frontend.sh`. They describe one particular server, and the
  brief doesn't list them. `prod.compose.yml` is kept, renamed to this repository's
  stack. Written here since, for any host: a `backend/Caddyfile` that takes the
  site's name from `backend/.env`, and `backend/cli/build-frontend.sh`, which
  builds where it runs ([DEPLOY.md](DEPLOY.md)).
- **`.docs/`.** Its architecture document describes an earlier design (retrieval over
  course documents) that isn't in this repository. Comments in `backend/wsfs/` still
  cite "ARCHITECTURE.md invariant 11", and `room.svelte.ts` cites `SCENARIOS.md`.
  Those references were already broken in the source, and both comments explain
  enough without them.

## Deviations from the brief

### The scan

- **The repository uses SHA-1, not SHA-256,** and `main` had three commits when the work
  began, not one: the initial commit, a README, and the owner's dev-container file. The
  brief expected SHA-256 and a single README commit. Nothing was re-created or rewritten.
- **The scan is `scripts/scan.sh` plus `scripts/scan.py`.** The shell script is the entry
  point the brief asks for; the checks are in Python (standard library only), so the hooks
  behave the same on Linux and macOS, whose `grep` has no `-P`.
- **A `commit-msg` hook as well,** so commit messages are checked before they exist,
  not only at push time.
- **Patterns made precise where the literal one would flood:**
  - `sk-` must start a token (not `task-` or `disk-`) and be followed by a letter or digit.
  - `AKIA` must have the shape of an AWS key id (16 more capitals or digits); a bare
    `AKIA` turns up by chance inside the base64 integrity hashes of `package-lock.json`.
  - The course number must not be part of a longer number (`16.1001` is not a hit).
  - The course code also matches with `_` or `-` between its parts.
  - npm integrity hashes (`sha512-…`) are blanked before matching: long base64 strings
    contain every short letter sequence by chance.
  - A long digit run inside a UUID is not reported: a UUID's last group is twelve hex
    digits, often all decimal, and it is an identifier, not a number anybody holds.
    Everywhere else nine digits or more are reported, and the few well-known constants in the code (hash and
    random-number multipliers, a z-index) are allowed one by one in the allow file.
- **Checks beyond the brief's list:** any file over 1 MB; Git LFS pointers (LFS content is
  pushed outside of git, where the scan cannot see it); submodules; credential-shaped
  assignments (`password = "…"`, `client_secret: "…"`); inline gitleaks allow-markers,
  which would silence gitleaks (gitleaks also runs with `--ignore-gitleaks-allow`);
  commit author and committer emails that are not GitHub no-reply addresses; and the
  source repository's own name. gitleaks always runs with its default rules, so a
  committed `.gitleaks.toml` or `.gitleaksignore` cannot weaken it.
- **The scan reads whole files, not only diffs,** for the tree and the index, and every
  added line of every commit for history. History is read with `git log -p --text`, so a
  `.gitattributes` entry cannot hide a file's content as "binary".
- **Commit identities are not checked for institution names.** The commits in this
  environment carry the owner's handle in the author name, as GitHub shows it anyway;
  only the email addresses are checked.

### Setting it up

- **`.env.example` is `backend/.env.example`,** not at the root: the backend's compose
  files read `backend/.env`, and a second copy at the root would drift. The quick start
  copies it there.
- **The quick start has one step more than the brief's:** `(cd frontend && npm ci)`.
  `./dev.sh` starts the frontend's dev server but doesn't install it.
- **The stack has its own names and ports:** containers and the compose project are
  `wsfs-aitutor-*`, the API is on 8001 and the database on 5556, so it can run beside
  the source app's stack on one machine. `./dev.sh --id NAME` runs further stacks.
- **`backend/cli/test.sh` always uses its own compose project,** `wsfs-aitutor-test`.
  Under compose's default project (the directory's name) its
  `down -v --remove-orphans` could reach another stack started from a directory of the
  same name.
- **Postgres's data folder can be a Docker volume:** `AI_TUTOR_DB_DATA=ai_tutor_db`.
  Postgres can't start on a shared folder whose file owners it can't set, which some VM
  and container setups have.

### The database (section 4)

- **One baseline migration,** `backend/alembic/versions/baseline.py`, with
  `backend/database/__tests__/migrations.py` checking that it builds exactly the tables
  the models declare.
- **The equivalence check was a script, not a test,** because the test would need the
  source to compare with. It compiled `CreateTable(table)` and every `CreateIndex` for
  the postgresql dialect, for every registered table, in the source (96 tables) and
  here, and compared the text:

  ```
  40 tables here; 39 identical to the source; 0 differ; new here: ['wsfs_local_rooms']
  ```

  `wsfs_local_rooms` is the collaboration store described below. `WorkspaceConfig`'s
  fields don't show up in this comparison, because the column is JSON.
- **`WorkspaceConfig` keeps only `tutor_enabled`** (section 9). Every other field was
  for an experiment or a feature that was removed. Rows that hold other keys still load:
  unknown keys are ignored.
- **The legacy file system is gone:** `routes/workspace/filesystem.py`, with
  `bandaids.py` and `utils/delta.py`. `wsfs` had replaced them in the source, and
  nothing kept still called them.

### Collaboration (section 5)

- **`none` keeps documents in the app's own database, not in memory.** The keeper that
  writes collaborative documents back to files remembers which rooms it has created and
  assumes a room is never lost. An in-memory store loses every room on restart, and the
  keeper would then write to rooms that no longer exist. `wsfs_local_rooms` holds each
  room as one Yjs update, merged under a row lock.
- **In the browser, `none` polls:** `GET /collaboration/rooms/{room}?since=` every two
  seconds (ten when the tab is hidden), and `POST /collaboration/rooms` for its own
  changes. The room is in the POST's body rather than its path because the generated
  client can't send a path parameter and a body together. Two tabs see each other
  within a poll, and a tab that is typing reads straight after each of its own
  sends, so the last save holds everyone's typing, up to what that tab had heard.
  For real-time collaboration, use `y-sweet`.
- **What polling can't do:** a tab that isn't typing hears the others only at its
  next poll, up to two seconds later (ten when the tab is hidden), and there are no
  cursors. When two people stop typing within about a second of each other, the
  saved file can miss the other's last few keystrokes until either saves again: a
  tab saves half a second after its own last keystroke, and a polled tab may not
  have heard the other by then. The room and every screen have them. `storm` caught
  this in one of its two complete runs under `none`, in its JSON check. Closing it
  would mean changing when every provider saves, which the brief rules out, so it is
  written down in `COLLABORATION.md` instead. The collaborative scripts were run under
  `y-sweet` as the brief asks.
- **`none` is refused anywhere but development and tests,** an unset `ENVIRONMENT`
  included, so a deployment has to choose a collaboration service.
- **A room's token, and its reads and writes under `none`, need a subscription** to the
  workspace the room's file belongs to, whichever service is chosen.
  `routes/liveblocks.py` is gone; the Liveblocks token now comes from
  `GET /collaboration/token?room=`, as `{provider: "liveblocks", token}`.
- **The Y-Sweet image is pinned by digest,**
  `ghcr.io/jamsocket/y-sweet@sha256:d61ba0fa…`, which reports version 0.9.1. The image
  has no version tag later than `v0.1.2`, only `main` and `latest`. `@y-sweet/client`
  is 0.9.1. Its debugger link is turned off, because it would send the room's token to
  a third-party site.
- **Rooms have a generation, so a change of service can be done safely** (added after
  the extraction; not in the source). Changing `COLLABORATION` on a used database
  breaks the files opened before the change: saves answer 500, or typing is lost.
  Clearing the rooms by hand isn't enough either. In Chromium, a browser that had
  used Liveblocks came back after a switch to `none` and merged its IndexedDB copy of
  the old room into the new one, and the file held its whole text twice.
  - `wsfs_rooms_generation` (one row) names the current generation and the service
    its rooms are in.
  - `python -m wsfs.collaboration.generation reset` forgets every room and starts a
    new generation. Browsers name their copies after the generation (the first
    generation is empty, so existing copies keep their names), so an old copy is
    never opened.
  - `... generation check` lists rooms holding typing their file never got.
  - A start under another service than the rooms are in is refused while there
    are rooms.
  - `COLLABORATION.md`, "Changing service", has the steps.
  - **Going back to a service used before** left each file's old room there, and
    the backend, having forgotten it, seeded the file's text on top: the file
    said its text twice. Found switching `y-sweet`, `none`, Liveblocks, `y-sweet`
    on one database. A room the backend never filled that holds text is now
    rebased if it says the file, and otherwise brought to the file's text by a
    diff (`Replace` in `wsfs/rooms.py`). Checked in Chromium with that sequence:
    the file shows its text once, and the work typed under `none` is there.
  - Checked in Chromium, Liveblocks to `none`, one kept profile:
    - Starting under `none` without a reset was refused, with the message.
    - `check` read the room from Liveblocks and found nothing unsaved; `reset` then
      forgot it.
    - The returning browser opened `main.py` with its marker once and 10 lines,
      and the stored file matched. Its old copy was still there under the old
      name, unread.
  - **Still true: the new service must not already hold these files' rooms.**
    Switching back to Liveblocks, whose project still held the old room, put the
    text in twice. Naming the service's rooms after the generation too would end
    that; it isn't done.

### `none` is told rather than polled, added afterwards

The two bullets above on polling describe `none` as extracted. Since then:

- **The watching tab holds one watch open for all its rooms,** `POST /collaboration/rooms/watch`.
  The backend answers it as soon as one of those rooms is written to, by a browser or
  by the keeper (the tutor's edits, a restored version), and the tab then reads that
  room. A room's version is counted in the backend's process and carries an epoch, so
  a restart reads as a change. It waits up to 25 s holding no database connection, so
  the admission gate waves it through as it does streams.
- **One watch per browser, not per tab or per room.** Over HTTP/1.1, as the
  development server speaks, a browser keeps six connections to a host for all its
  tabs, and each tab's event stream holds one. With a watch per tab, three tabs of one
  workspace held all six, and saves and reads queued behind them:
  `e2e/browser/math-tools.mjs` (three tabs on one board) failed 8 of 23 checks under
  `none`, every tab showing a reason the file didn't hold, and passed under `y-sweet`.
  Now the tab holding the browser's Web Lock watches, the others poll as before, and
  one of them takes the watch over when that tab closes. Two people are two browsers,
  and each watches. Since then, math-tools under `none` passed 25 of 25 twice, where
  before it failed both runs.
- **The poll stays, slower.** While the watch answers, each room reads every 20 s, for
  anything missed. When it fails (a backend without the route), every room reads at
  once and then every 2 s, as before.
- **What it changed,** in Chromium on one stack, the backend the same and only the
  browser's client swapped: typing between two tabs took a median of 295 ms one way
  and 1,046 ms the other when polled, and 80 ms and 88 ms told. Storm's JSON part,
  where the save race showed, with seeds 1 to 6: told, all six passed (seed 3 on a
  second run; its first never signed in, a page load timing out). With polling, the one
  failure in five complete runs (seed 4) was the check, not the race: the server held
  49 lines and both tabs the same first 46, because the check reads the lines Monaco
  has drawn and the list had grown past the editor. Seed 5 never signed in (a page
  load timed out). So these runs don't show the race closing, since polling didn't
  hit it here either; the timings are the evidence: a tab now hears the other well
  inside the half second it waits before saving.
- **Still one process.** With `WEB_CONCURRENCY` above 1, a change made in another
  process reaches a tab only at its 20 s read, and `none` is still refused outside
  development.

### Editors and add-ons (sections 6 and 7)

- **Which editor a file opens in** is one function, `chosenView`, over one table,
  `VIEWS`, in `frontend/src/lib/documents/views.ts`. A row is a name, a test on the path
  and, for an editor that needs only the file's text, its component. The pinning test
  came first. It records 61 file names, the view each opens in, and which JSON dialect
  each parses as, and it passes unchanged after the restructuring.
- **The workspace's `aside` became `addons`,** an array of `WorkspaceAddOn`s. The first
  add-on with an `aside` draws it. A file opens read-only if any add-on says so. Banners
  are drawn by `WorkspacePane` under its own notices. An add-on that throws is caught
  and logged, and the workspace carries on.
- **When the events fire:** `acted` on every change the person makes, `ran` when a
  terminal run finishes, `opened` when a tab opens on a file.
- **The examples are on in development only,** with `?addons=logger,nudge`. In
  development the nudge waits 30 seconds rather than its default two minutes. A
  production build still contains the examples' code, but never runs it.

### Sign-in (section 10)

- **The generic OIDC provider verifies ID tokens with the algorithms its discovery
  document lists,** or with `OIDC_SIGNING_ALGORITHM` when that is set.
  `routes/__tests__/oidc.py` signs in through a made-up provider and checks the
  refusals.
- **Microsoft sign-in is for one tenant,** `MICROSOFT_TENANT_ID`, and is offered only
  when that and the client id are set. Its ID tokens are verified as RS256 against
  that tenant's keys and issuer, and one for another tenant is refused. Changed
  afterwards; `routes/__tests__/microsoft.py`.
- **GitHub sign-in takes the account's primary email, and only once GitHub has
  verified it.** Otherwise it refuses, saying so. Changed afterwards;
  `routes/__tests__/github.py`.
- **An institution-specific single sign-on was replaced by the generic OIDC provider,**
  configured entirely by environment variables.
- **`JWT_SECRET_KEY` is required outside development:** the backend refuses to start
  without it. In development, a fixed key is used that is visibly not a secret.

### The tutor (section 11)

- **Each provider is built the first time it is asked for, and only offered when its
  key is set.** The default model is the first one with a key, in `.env.example`'s
  order, unless `TUTOR_MODEL` names another.
- **With no key the tutor still takes questions,** and answers each with "the tutor
  isn't set up", whichever model or thinking level the panel names.

### Smaller changes

- **CORS:** the source's one production origin was removed. The development origins
  remain.
- **Desmos is optional:** without `DESMOS_API_KEY`, `/desmos.js` answers 404 and the
  whiteboard hides its Desmos tool. In the source the key was required in production.
- **Admission control:** `WAITS_ON_A_MODEL`, the routes that hold a request open while a
  model answers, is empty. Its two entries were study routes, and the tutor answers
  through a stream instead.
- **Dependencies dropped because nothing kept imports them.** Backend: `polyfactory`,
  `pygit2`, `tiktoken`, `jsonref`, `bcrypt`, `trio`, `llama-parse`, `pandas`,
  `slackclient`, `llama-index`, and the whole `notebook` group. Frontend: `turndown`,
  `@zoom/videosdk`, `dockerode`, `@ant-design/icons`, `@storybook/test`, `y-utility`.
  `package-lock.json` changed by removals only.
- **The workspace route is `/app/`,** with `?activity=` as before. A plain landing page is
  at `/`.

### Signing in as an AI agent, added afterwards

The owner asked for a way for AI agents to sign in to a deployed server, where
`/dev/session` doesn't exist. Nothing of it is from the source. [AGENT-LOGIN.md](AGENT-LOGIN.md)
is the documentation. The choices:

- **Off unless `AGENT_LOGIN=1`.** The route answers 404 otherwise.
- **A platform admin issues tokens,** in the `AgentTokens` panel: 32 random bytes
  after a `wsfs_agent_` prefix, shown once, kept only as their SHA-256, with a name,
  the issuing admin, and an expiry of 1 to 365 days that can't be left out. Revoked
  in the same panel. The scan refuses a token's shape.
- **A token names nobody** (the owner's choice): the agent names the account in
  `X-Agent-Email`, so an egress proxy that swaps placeholders for real values can
  hold the emails too and decide which accounts an agent may become. Admin is had by
  naming an admin's email. Only existing accounts, matched by email as the other
  sign-ins match it; none is ever made.
- **An access token that names the agent token, and no refresh cookie.** Every
  request an agent's session makes checks that its agent token still stands, so
  revoking one ends its sessions at once (a person's requests skip the check).
  The agent-token routes refuse any agent's session, admin or not, so an agent
  can't issue itself a token. Room tokens it already got from the collaboration
  service last as long as that service says.
- **One undifferentiated 401** for every refusal, a header given twice included;
  the log says which, naming the token by its name and never by its value, and
  never showing an email header that holds a token.

### Who may do what, tightened afterwards

Found while documenting the routes, and fixed, each with a test that fails without
the fix:

- **Only a workspace's owner may share it,** as only the owner may make it read-only.
  `routes/__tests__/workspace_share.py`.
- **An activity opens only for those enrolled in its course,** not before its release
  for a student, and never for somebody it is blocked for. A block holds for a workspace
  made before it. This is checked where a workspace is made and where the default
  one is opened, in one place: `require_may_open` in `routes/roles.py`.
  `routes/__tests__/opening.py`.
- **An activity's description,** the tutor's instructions for it, is read only by
  those who administer its course. (Since retired: an activity has no
  description, and its instructions are `/activity/TUTOR.md`.)

### No caches of database rows

`User.email_cache`, `CourseEvent.peer_to_peer_cache` and `Workspace.shared_cache` kept
a value for the life of the process, so a change made in the admin panels, or by
another process, wasn't seen until a restart. The owner asked for them to go: each
is a query now. `database/__tests__/fresh_reads.py` changes each value underneath and
reads it straight back.

### Reading a room

Reading a file's room from Y-Sweet or Liveblocks treats only a 404 as an empty room.
Any other refusal (401, 403, 429, 5xx) raises, instead of being saved over the file
as if the room were empty. `wsfs/__tests__/collaboration.py`.

### The documentation pass

Public modules, classes, functions and routes have doc comments written for someone
hovering over them, and where a comment explained a quirk, a test now shows it.
Route docstrings reach the OpenAPI document, so the generated clients were
regenerated with them.

### Tests removed

Only with the feature they tested. Backend:

| Test | Went with |
|---|---|
| `routes/__tests__/file_system.py`, `routes/workspace/__tests__/filesystem.py` | the legacy file system |
| three tests of one dated research experiment, in `routes/__tests__/` | that experiment |
| `routes/__tests__/queries.py` | the structured-query experiments and their OpenAI helpers |
| `routes/admin/__tests__/course.py` | chunking and embedding course documents |
| `utils/__tests__/root.py` | `utils/root.py`, which nothing kept used |

In the frontend, only the type tests of the `/study` and `/progress` calls went, with
the calls.

### Calls, restored afterwards

The brief removed the source's Zoom route and `@zoom/videosdk`. After the
extraction, the owner asked for calls in shared workspaces back, and allowed the
archived Zoom code to be read for it. Nothing of that code was copied: it was a
React wrapper round Zoom's sample app (antd, immer, lodash, its own copy of the
SDK's media files). What is here was written anew and does less:

- `GET /call/available` and `GET /call/token?workspace=`, in `backend/routes/call.py`.
  The token is the Video SDK JWT, signed by the backend with `ZOOM_VIDEO_SDK_SECRET`,
  for the workspace's own session (its encoded id). Only somebody subscribed to a
  shared workspace gets one. Its owner joins as host and everybody else as a
  participant. The token has only the fields Zoom requires; nothing about the
  person is in it.
- `frontend/src/lib/call/`: a `Call` that uses the SDK directly, and a panel with
  join, mute, camera and leave. No screen share, recording, chat or settings. The
  SDK loads on join, as its own chunk, and fetches its media workers from Zoom's CDN.
- The name shown in a call is typed by the person, and remembered in their
  browser. The account's email is not sent to Zoom.
- `@zoom/videosdk` is 2.6.10, the current release; the source pinned 2.3.0. It is
  under Zoom's own terms (see `THIRD_PARTY.md`).

### Changed afterwards, at the owner's request

These came after the extraction and make the repository differ from the source on
purpose. The equivalence check above predates them, so the tables they add are new
here too.

- **Signing in.** The sign-in page offers the providers that are set up, and in
  development a "Development sign-in" section: the seeded people as links, and one
  email box. There is no password box, because development checks none. The list
  comes from `/login/providers` (`development`, which is empty outside development),
  so the page and the seed can't disagree. `/dev/login` and `/dev/session` lowercase
  the email. `e2e/browser/login.mjs`.
- **More than one course.** `/activity/all` answers with the asker's courses,
  each with their role in it, whether they administer it, and its activities (by
  slug where there is one); a course with no activities is listed too. The page at
  `/app/` with no activity lists them, with a link to the admin panels for a course
  the person administers. The roles themselves were already per course (below).
  `e2e/browser/course-roles.mjs` signs in as someone on the staff of two courses.
- **Starter files are placed by the server, once each.** The browser no longer
  places them. The owner's open (`/workspace/default`) places every starter file
  the workspace has never been given and records it (`given_starter_files`),
  so a file the student deleted doesn't come back, and one an admin adds later
  arrives. See `backend/routes/workspace/starter_files.py`.
  `e2e/browser/starter-folders.mjs`.
- **A created file's text is stored once.** `wsfs_texts` holds each text by its
  digest, and a create's `TextContent` names it (`seed`) instead of carrying the
  text in its delta. Fifty workspaces given the same starter files took about
  780 KB before and 11 KB after. The `wsfs_texts` migration converts existing
  creates.
- **The tutor reads the workspace.** On every question it can list, read and
  search the workspace's files and read the last run's output (on the server,
  as the asker, through the same access check as the routes), and point at lines,
  propose an edit or propose a new file (in the browser, as a card the student
  applies or dismisses). Up to twelve rounds of tool calls (`MOST_TOOL_ROUNDS`).
  `TUTOR.md`; `e2e/browser/tutor-code.mjs`.
- **Earlier answers are replayed with their tool calls.** The source gave the model
  an earlier answer's words, followed by a line naming the tools it had used. Kimi
  copied that line and stopped making calls. Each call now goes back as a call,
  with its result cut to 1,500 characters (`_replayed` in `tutor.py`). Kimi also
  no longer offers thinking `off`, at which it stopped using its tools. `TUTOR.md`.
- **Who is signed in, and signing out.** The source's app had no way to sign out.
  The site root, a workspace's account menu, the course picker and the admin page
  now say who is signed in and sign out (everywhere, as `POST /login/logout`
  always did). A sign-in that names nowhere lands on the courses.
- **The admin page lists its panels by what they do,** under headings
  (`admin/catalog.ts`), where the source showed a search box of component
  names. `?panel=` still takes the component name. Somebody it has nothing for
  is told who it is for (`(admin)/+error.svelte`). Each panel's button says
  what it does ("Copy", "Save details") where every one said "Execute", and
  clears the last error when pressed again. An activity's and a course's
  settings are not forms of their own any more: "Activity settings and files"
  and "Course settings and files" show the activity's or the course's own
  files as the workspace does (in a frame, `/app/embed/`), with `settings.json`
  open first as its form and what the tutor is told beside them. (A link to a
  panel they replaced opened the one that took its place, until those
  redirects and the retired forms' schema routes were deleted.)
- **Long frontend files are split.** `Workspace.svelte`, `FileView.svelte` and
  `FileTree.svelte` are split into single-job modules under `lib/workspace/`
  (listed in its README); `json/document.ts` into `paths`, `rebase`,
  `format-judge`, `list-repairs` and `plain`; `whiteboard/text-records.ts` into
  `board-file`, `edits` and `settling`; `notebook/model.ts` into `nbformat`,
  `judge`, `repairs` and `damage`. Each old path re-exports what it exported,
  and behavior is unchanged; the whiteboard's copy of json's `splice` is gone.
  A third split took `wsfs/workspace.ts` (`connect`) into `types`, `mutations`,
  `snapshots`, `rescue` and `waiting`, and `workspace/room.svelte.ts` into
  `rooms`, `room-types`, `room-text`, `room-store` (a room's storing, now a
  `Storing` class of its own) and `room-record`. No production file in the
  frontend is now over 1,000 lines. Mutation checks during the second split found two
  gaps in tests that were already there: nothing fails if the board's reader
  stops checking the commas between records (`byLines`), or if the notebook
  stops ending the file with a newline after cells it takes back from past
  the closing brace (`restoreCells`). Both now have tests: `TextRecords.Commas`,
  and the `ending` checked by `NotebookText.Leftovers`.
- **An activity has a release.** `course_events.timestamp` meant both "made" and
  "opens to students"; the second is now `released_at`, with `time_zone`, the IANA
  zone staff set it in (the `release_dates` migration copies `timestamp` across, so
  nothing opens at a different time). Staff set a release in the admin panels as a
  date, a time and a zone (`ReleaseInput`); the server works out the instant, and
  reads a wall time the clocks skip or repeat with `fold=0`. A student sees an
  activity not released yet listed with when it opens, on its zone's clock, and is
  refused it until then; staff open it at any time. Browsers name some zones by
  their old names (`Asia/Calcutta`), which Debian's zone database no longer has, so
  the server reads those as their names now (`utils.time.RENAMED_ZONES`).
  `backend/routes/__tests__/release.py`.

## Roles belong to a course

Decided by the owner after the extraction, and made on its own branch. The source
kept one role per user, in `users.role`, and that one value answered every
question about a person in every course. Now:

- **A course role is kept on the enrollment.** `course_enrollments.role` is
  `student`, `assistant` or `instructor`. The default is `student`, and a check
  constraint holds the column to those three. Enrolling, one person or a batch,
  sets it.
- **Being a platform admin is a boolean, `users.platform_admin`, and
  `users.role` is gone.** A flag can't hold a value from the old vocabulary for
  some code to read as a course role, so every question about a course has to
  go through the enrollment. Old SQL that still sets `users.role` fails loudly
  rather than writing a value that nothing reads.
- **"Not a student" in a course** means a platform admin, or an assistant or
  instructor of that course. It decides who opens an activity before its release,
  and who may open another student's shared workspace in an activity that isn't
  peer-to-peer. It is per course: an instructor of one course is a student in
  another.
- **Role blocks name a course role.** Any other value is refused with 422.
- **The admin page.** Assistants and instructors get the course and activity
  panels and their routes, for the courses they staff and no others. Any other
  course, or an activity id that doesn't exist, gets 403. Making courses and
  users, enrolling, and the encode/decode panel are for platform admins only.
  `/admin/check` lets in staff of any course and platform admins, and says which
  the caller is. The page offers only the panels the caller may use
  (`frontend/src/routes/(admin)/admin/offered.ts`).
- **One module, `backend/routes/roles.py`,** answers "is this person a platform
  admin?", "what is their role in this course?" and "may they administer this
  course?". It caches nothing, so a changed role counts from the next request.
- **The migration** is a new revision, `course_roles`, after `baseline`, with a
  downgrade. Existing admins stay platform admins. Nobody's course role can be
  worked out from the old column, so every existing enrollment becomes `student`.
  No data had to move, because the owner's stack is set up new.
- **The table-equivalence check changes.** Run again, it gives: 40 tables here,
  37 identical to the source, 2 different (`users` and `course_enrollments`), 1
  new (`wsfs_local_rooms`). The two that differ are where the roles moved, and
  the change is on purpose.
- **The API changed.**
  - `/user/info` returns `platform_admin` instead of `role`.
  - `/admin/check` returns `{platform_admin}`.
  - Creating a user takes `platform_admin`, and leaves it as it is when the
    request doesn't give one.
  - Enrolling takes `role`.
  - Dropping an enrollment has its own request schema.
- **The seed.** `admin@example.edu` is a platform admin and the instructor of
  Intro to Programming. The two students are students.
  `e2e/browser/enroll.sh <email> [course] [role]` sets a role, and
  `e2e/browser/course-roles.mjs` checks all of the above in Chromium.

Checked on that branch, under `none`:

| Check | Result |
|---|---|
| pytest | 158 passed, including the tests of who may administer which course |
| vitest | 825 passed, 8 skipped |
| `svelte-check` | 0 errors, 21 warnings |
| `vite build` | builds |
| `course-roles` | 20/20 |
| `usage` (2 people; then 3 in one workspace) | every mark survived a reload, and each of the 3 saw all 3 |
| `drive` | 5/5 |
| By hand | An assistant of one course, who is a student in another, was offered 13 panels and saw only their own course in every picker and list. The platform admin was offered 18 panels and saw every course |

### Launching from a course (LTI), added afterwards

The source had no LTI code; the owner asked for it after the extraction, on by
default. It is written here from the LTI 1.3 and OpenID Connect specifications and
does the least that is useful: a resource link launch signs a person in, enrolls them
in the course the LMS's course is connected to, and opens the activity the link
names. No deep linking, grades (AGS), rosters (NRPS) or launches in a frame.
[LTI.md](LTI.md) is the documentation. The choices, each the cautious one:

- **An LMS is used only once an admin registers it,** with its deployments. Nothing
  registers itself.
- **A person is the LMS's `sub`,** linked to an account on their first launch.
- **An LMS's emails count only if the admin trusts it with them.** Untrusted, a new
  account gets a made-up address rather than the email the LMS claims, since the
  other sign-ins and the admin pages find accounts by email; and a launch whose
  email has an account here is refused. Trusted, the email names a new account or
  matches an existing one. Never an admin's account, on any launch.
- **A course launched from is kept per deployment,** as LTI only promises its id
  unique within one; and once anybody has launched from an LMS, its issuer and
  client id can't be changed.
- **A launch enrolls only students,** and never changes a role. Merged after course
  roles, it reads no LMS role: the owner chose that admins say who staffs a course
  (the enrollment's role), rather than mapping an LMS's Instructor onto one.
- **Enrollment happens only in a course an admin has connected,** and only adds.
- **The tool's key comes from `LTI_PRIVATE_KEY`,** or is made and kept in the
  database. Nothing signs with it yet.
- **A review of the launch code, by a second agent given the code and not my
  conclusions, found eight problems,** each fixed with a test that fails without
  the fix: the email rule above; the admin rule checked only on a first launch;
  two first launches or enrollments at once (a 500, and a duplicate enrollment that
  breaks the course for that person); key fetches that answered 500 on failure,
  followed redirects and weren't shared; a cookie per login, which a page
  elsewhere could pile up; the platform's error text repeated on this site's
  page; courses keyed per platform rather than per deployment; and an LMS's
  identity changeable under its people.
- **Hand-written on `python-jose`,** which the backend already used, rather than an
  LTI library: the established Python one is no longer maintained, and its
  maintained fork is synchronous. `cryptography` became a direct dependency, for
  the keys.

## Bugs fixed on the way

Each fix has a test that fails without it, except the e2e script fixes and the mode
change. The beat fix's test is `e2e/browser/beat.mjs`, which already had the check that
caught it; it fails without the fix often but not always.

| Bug | Also in the source? |
|---|---|
| `Preview.svelte` imported a type through an alias, `$wsfs`, that doesn't exist, so `svelte-check` failed | yes |
| The dev sign-in form submitted itself, reloading the page under the sign-in request; sometimes the reload won | yes |
| An activity with an empty description had every tutor question refused: the panel sent `""` as the tutor's instructions, and the server takes `null` and refuses `""` | yes, for an activity without a description |
| `routes/__tests__/user.py`'s `test_get_info` expected a response without `encoded_id` | yes, the test was stale |
| `backend/.gitignore`'s `blobs` line also ignored `backend/wsfs/blobs/`, the code that stores blobs | no, the extraction's own |
| The dev seed added a second subscription each time it ran, after which one activity answered 500 | no, the extraction's own |
| With no model key, a question that named a model or a thinking level was refused with a validation error, so the panel showed nothing useful | no, the extraction's own |
| Under `none`, two tabs typing in the same couple of seconds each saved their own half, and the later save overwrote the earlier; both tabs showed the whole text, but the file didn't hold it | no, the extraction's own |
| `e2e/browser/enroll.sh` reached the backend by its container's name, which resolves only inside Docker's network | yes |
| `e2e/browser/enroll.sh` had lost its executable bit, so every browser script stopped at its first line | no, the extraction's own |
| `e2e/browser/lib.mjs` named one Playwright build of Chromium | yes |
| `agent.mjs` passed its 120-second timeout where Playwright expects the waited-on function's argument, so the wait gave up at the default 30 seconds | yes |
| Ported e2e scripts opened `demo.py` and `Welcome.py` and signed in as users who existed only in the source's database, so on a fresh clone they stopped before testing anything | no, the extraction's own port |
| The seed's activities weren't peer-to-peer, so a student's Share link answered "Cannot subscribe to another student's non-peer-to-peer workspace" | no, the extraction's own |
| `e2e/clients/setup.py` made its workspaces in whichever activity the database listed first | yes, the query is the source's |
| `e2e/browser/usage.mjs` looked for a list of workspaces by name, which the app doesn't have, and for file names as text, which the tree doesn't render as one piece | yes, the source's copy is the same |
| `e2e/browser/usage.mjs` waited after a reload for the network to go quiet, which a workspace's open stream never lets it do | yes, the source's copy is the same |
| A beat track's name lost its caret when somebody else moved the track while it was being typed in, so the next keys went in front of the name: the field was emptied for the moment the track was missing from the text. It shows when the move reaches the other tab in two parts, as it does over `y-sweet` (`beat.mjs` failed three runs in four) | the code is the source's; not checked under Liveblocks |
| The development Y-Sweet, which checks no key, was published on every interface, so anyone on the same network could read and write its rooms. It listens on localhost now | no, the extraction's own |
| `./dev.sh down` left Y-Sweet running after a stack started with `COLLABORATION=y-sweet`: compose leaves alone the services of a profile it isn't told about | no, the extraction's own |
| The dev database's default folder, `backend/docker/.local_db/`, wasn't ignored, so `git add -A` after a quick start could take in a database of whatever was typed into the app | yes: no `.gitignore` in the source names it |
| `e2e/browser/collab-host.mjs` left straight wires out of its view of a circuit (a box zero pixels high counts as hidden), clicked parts off their line once readings were shown, dragged parts from a grid dot (which draws a new part), and read the board before any tab had opened it, so its stop report flagged files nobody had touched | yes, the source's copy is the same |
| `/admin/user/create` answered 500 the second time it was given an email with capitals in it: it stored the email lowercased and looked it up as given | yes |
| The tutor kept being shown documents nobody had open: the registry held handles in deep `$state`, so the one an editor closed with never matched the proxy it held | yes |
| A file's header was found only in the case it was written in, though its module said otherwise | yes |
| A new workspace got a second copy of any starter file in a folder, at the top: the page placed what it hadn't seen appear by name, not path. `e2e/browser/starter-folders.mjs` | yes |
| The admin panels' batch boxes said "Bio", and two panels reported their failures as "Failed to update course event block" | yes |
| Typing in the first second after a file opened reached the room but was never stored: the editor was handed over for watching only after its first analysis, which can take a second. `e2e/browser/typed-at-once.mjs` | yes |
| What a person typed while their editor joined its room was dropped when the room had moved on meanwhile; it is merged in now (`carryIn` in `room-text.ts`) | not checked |
| Ctrl+Z in a shared file undid by position, so after somebody typed above, it changed the wrong characters ("line three XYZ" became "line e XYZ"). It now takes back only the person's own edits, where they are now, never a tidy (`lib/editors/code/undo.ts`) | yes |
| `molecule.mjs` read the stored file before the tidier had run, and failed one run in three | no, the extraction's own script |
| Running Python wrote an empty `__init__.py` into the student's work: at the top, and in each folder from the run file's up. Their file tree showed it and the server kept it. `add_to_sys_path.py` wrote one into every folder it put on `sys.path`; no import needs one, and a folder with one hid a module of the same name, such as `statistics`. `e2e/browser/run-imports.mjs` | yes |
| A reading drew every word under Check in red unless it was "Right!", so a short answer checked against what was expected ("Compare: 10", having written 10) read as marked wrong. Only a pick is red or green now (`tone` in `format.ts`) | not checked |

## Noticed and left alone

- **A share link answers 500 when its owner has two workspaces in that activity.**
  `/workspace/default/owner` expects exactly one. The app only ever makes one, but
  `/workspace/create` will make a second, and `e2e/clients/setup.py` does: each
  person's own workspace plus the shared one in the same activity. Checked by asking
  for the first `setup.py` user's link. The route is the source's, unchanged.
  `usage.mjs` uses its own users, so it isn't affected. Since then a person has one
  work per activity, which the database holds them to, `/workspace/create` is gone,
  and `setup.py`'s shared workspace is one more user's.
- **One C++ run never finished.** It was the first after the dev server started, and it
  was still running after five minutes. Every later run, including ones started straight
  after opening the file, finished within ten seconds. It hasn't been reproduced.
- **The nests test runner can't load any module that reaches the Python kernel:** its
  plugin drops the `?raw` query on the kernel's `.py` imports. That is why the tutor's
  instruction rule has a module of its own. The plugin is vendored as it is, so it
  wasn't changed.
- **Changing `COLLABORATION` on a database already used breaks the files opened
  before.** `wsfs_rooms` records that a file's room was created, not in which
  service, and the keeper trusts it across restarts. Found when a stack that had
  run under `y-sweet` was started under `none` on the same volume: 97 of 106
  remembered rooms were missing from `wsfs_local_rooms`, and every save of those
  files answered 500. The other way round, `none` then `y-sweet`, loses typing. The
  first session on such a file had its room token refused (Y-Sweet: no such
  document), and the file it saved held only the end of what was typed. A second
  session saved normally. The table and the keeper are the source's; with three
  services to choose from, it is easier to run into here. `COLLABORATION.md` now
  says to keep one setting per database. Keying the table by service would change
  a table the equivalence check holds to the source's, so it wasn't done.
- **`npm run check` on a clone that has never run the dev server reports 4 errors**,
  all in `src/routes/vests/[...path]`, all "Cannot find module './$types'" or follow
  from it. With no `svelte.config.js`, `svelte-kit sync` reads `vite.config.ts` as a
  build's config, and for a build the sweater-vest plugin hides that route, so sync
  writes no types for it. The dev server writes them, and they stay: after one
  `./dev.sh`, `npm run check` reports 0 errors. The source's `vite.config.ts`, check
  script and SvelteKit version are the same, so it does the same. CI runs only the
  scan, so it isn't affected. The plugin is vendored as it is, so it wasn't changed.

## Allowed by `scripts/scan-allow.txt`, and why

Each entry in the file carries its reason. In brief:

- the owner's dev-container file, exactly as already published (pinned to its blob);
- the no-reply address in the co-author trailer that credits Claude in commit messages;
- the owner's GitHub handle where the vendored libraries name their own repositories;
- a CI workflow's bot address in a vendored library;
- the favicons and `package-lock.json`, which the binary and size checks would
  otherwise flag;
- six well-known numeric constants in the code (hash and random-number multipliers, an
  integer limit, a z-index).

## Checks

Everything below ran on one Linux dev container that drives the host's Docker, against
the quick-start stack, in Chromium through Playwright. The browser checks sign in, click
and type as a person would.

### Tests

| Check | Result |
|---|---|
| `npm test` (vitest, including the nests tests) | 823 passed, 8 skipped. The 8 need a real browser and are in the next row |
| `npm run report` (sweater-vest, in Chromium) | 42 passed, 0 failed |
| `npm run check` (`svelte-check`) | 0 errors, 21 warnings, once the dev server has run. On a clone where it never has, 4 errors in `src/routes/vests/[...path]` (see "Noticed and left alone"); the same in the source |
| `./backend/cli/test.sh` (pytest) | 146 passed |
| The editor-choice test (`chosenView` in `frontend/src/lib/documents/views.ts`, part of `npm test`) | passes: 61 names, each opening in the same view as before the table |
| The table-equivalence check (section 4) | 40 tables here, 39 identical to the source's, 0 different, 1 new (`wsfs_local_rooms`). Since roles moved onto the enrollment: 37 identical, and `users` and `course_enrollments` differ on purpose ("Roles belong to a course") |

### The quick start

A fresh clone with a fresh database volume, following the README's steps exactly. The
check script then confirmed:
- the sign-in page offers no providers;
- the dev sign-in works;
- `week-1-python` opens with its starter `main.py`, and the starter's text is shown;
- a second tab gets the first tab's typing, both edits survive a reload, and Python
  runs;
- the tutor answers that it isn't set up;
- `week-1-cpp` opens, and C++ compiles and runs in the browser.

It passed under `none` and again under `y-sweet`.

### The e2e scripts

Every script the brief lists, run under both `none` and `y-sweet`, as one person in
two tabs or as several people. `collab.mjs` isn't a script on its own: it is the
library that the beat, cards, circuit, molecule, notebook, switching, storm and
collab-host scripts are built on.

| Script | `none` | `y-sweet` |
|---|---|---|
| `json-dual-editing` | 20/20 | 20/20 |
| `switching` | 7/7 | 7/7 |
| `storm` | 21/22: the save race under "Collaboration"; 22/22 in its other complete run | 22/22 |
| `replay-history` (after `storm ONLY=beat` and `ONLY=molecule`) | run on whole-storm recordings, which it isn't made for | both tabs and the stored file end on the same text, for beat and molecule |
| `board-text` | 18/18 | 18/18 |
| `notebook` | 34/34 | 34/34 |
| `cards` | 32/32 | 32/32 |
| `beat` | 34/34 | 34/34 in six runs of six after the beat fix (1 in 4 before) |
| `circuit` | 40/40 | 40/40 |
| `molecule` | 38/38 | 38/38 |
| `math-tools` | 25/25 | 25/25 |
| `images` | passed: uploaded, previewed, tutor "not set up" | passed |
| `preservation` | all scenarios passed | all scenarios passed |
| `snapshot-on-screen` | 7/7 | 7/7 |
| `stalled-saves` | passed | passed |
| `typing-race` | passed | passed |
| `eol-drift` | passed: screen, collaborator and run agree | passed |
| `usage` (2 people; then 3 in one workspace) | every mark survived a reload, and each of the 3 saw all 3 | the same |
| `drive` | 5/5 | 5/5 |
| `two-questions`, `tutor-documents` | not run: they need a model key (below) | not run |

`collab-host` was also driven by hand under `none`, with two sessions. One typed into a
notebook cell and the other ran it (`42`); a shape was drawn on the board; circuit
parts were moved, relabeled and given new values, and a resistor was placed. Its stop
report found every file the same in every tab and on the server.

### The by-hand list (section 12)

| Check | Result |
|---|---|
| Python with `input()` | passed under `none` and `y-sweet`: the prompt shows on the page, and the answer reaches the program |
| Compile and run C++ | passed (`cpp 42`) |
| Ask the tutor about the open file | not possible without a model key; the panel shows the "not set up" answer |
| The tutor edits a `.tree.json` | not run: needs a model key |
| Draw on a `.board` | passed: `board-text` and `math-tools`, and a shape drawn through `collab-host` showed in both sessions |
| One file in two browsers under `y-sweet`, each seeing the other's typing | passed: two students, one through the other's share link; typing arrived in 70 ms one way and 130 ms the other, over the websocket to Y-Sweet. Under `none`, 0.4 s and 1.8 s |
| Go offline, type, come back online | passed under `none` and `y-sweet`: the typing stayed on screen offline, and a second browser saw it on the server once back online |

### The add-ons (section 7)

Both examples, in a real browser, with `?addons=logger,nudge`:
- `logger` logged the file being opened, 29 actions, and the run;
- `nudge` showed no banner while the person was busy and a banner after 30 quiet
  seconds;
- asking put the banner away, and the question reached the tutor.

Without `?addons=`, nothing was logged and no banner appeared. Passed under `none` and
again under `y-sweet`.

### The scan

`scripts/scan.sh history --report`, run at `e7d810a` (the commit before these notes),
scanned 27 commits and found 115 things. Every one is allowed by an entry in
`scripts/scan-allow.txt` that gives its reason; none failed:
- 55 traces: the owner's public handle, in the vendored libraries;
- 40 email addresses:
  - 24 are the no-reply address in the trailer that credits Claude;
  - 8 are git's SSH address of the vendored libraries' upstream repositories;
  - 8 are the GitHub Actions bot, in the vendored release workflows;
- 14 long digit runs: the numeric constants allowed one by one, each counted once in the commit that
  added it and once in the tree;
- 6 for binary content or size: the two favicons and `package-lock.json`, likewise
  counted twice.

The pre-commit and commit-msg hooks ran the scan on every commit made here.

## Checks I could not run

- **Collaboration under Liveblocks.** No Liveblocks key was available to use. The
  browser's Liveblocks provider is the source's. Its token now comes from
  `GET /collaboration/token`, whose tests cover who may have a room's token, but not
  Liveblocks' own signing, which needs a key. Every collaborative script was run
  under `y-sweet`, the other provider with a live connection.
- **Anything that needs a real model:** the `two-questions` and `tutor-documents` e2e
  scripts, and the by-hand checks "ask the tutor about the open file" and "have the
  tutor edit a `.tree.json`". No model key was available to use. Without one, every
  tutor path up to the model was checked: the panel, the question, and the "not set
  up" answer.

- **Video in a real Zoom call, seen on screen.** With the owner's Video SDK key,
  two Chromium browsers with fake camera and microphone joined the same call
  through Zoom, each listed both people, and one received the other's camera and
  microphone (about 2.5 MB in 20 seconds, over Zoom's media gateway and WebRTC).
  Headless Chromium draws the video tiles blank, its own view included, so the
  picture itself was not seen.

- **A real LMS.** None was available to use. Launches were checked against a made-up
  LMS that runs real LTI 1.3 with its own keys, in memory for the backend's tests and
  as a server for real Chromium (`e2e/browser/lti.mjs`), its pages on another site
  than the app's, so the launch's cookie was checked crossing sites. Where `LTI.md`
  says Canvas and Moodle show each value, and what they call it, was not checked
  against either.

## Things to know

- The brief names the repository `mitmedialab/wsfs-aitutor`; this clone's remote is the
  owner's own account. No URL of either is written into the repository yet.
