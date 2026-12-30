# A student opens the lab and runs it
<!-- nav: Opening and running -->

```video
name: student-runs-code
poster: 22.5
caption: A new student follows the lab's link, opens main.py, and runs it. Sections A and B print; Section C, with no scores, raises ZeroDivisionError.
```

Put yourself there with `tour/demo.sh state student`, open the link, and press Run.

Four things happened in that video. The page asked the server for the student's workspace, and the server made one. The workspace was given the lab's starter files. The browser opened the file system and drew the tree. Then pressing Run ran Python **in the browser**, and wrote the run down on the server.

## The link names an activity; the server finds (or makes) the workspace

`/app/?activity=lab-1-averages` is all a student needs. The page turns the address into one of three requests: somebody's own work, somebody else's, or a file system by its kind (an activity's own files, a course's).

```snippet
file: frontend/src/routes/app/opening.ts
from: export const load = (
to: : request("activityDefaultGet"
```

`request` is the app's typed client. Its first argument is an endpoint's `operation_id` from the backend's OpenAPI, so a renamed route is a type error in the frontend. The client in `frontend/src/lib/client/` is generated, so never edit it. Change the route, then run `npm run api` in `frontend/`.

The route behind `activityDefaultGet` checks that this person may open the activity, makes the workspace if there isn't one, and places the starter files before it answers:

```snippet
file: backend/routes/workspace/endpoints.py
from: activity_id = await DefaultWorkspaceForActivity.ExtractActivityIDorThrow(
to: await _give(db_session, workspace_id, activity, user_id)
mark: require_may_open
mark: _give(
```

The starter-file rules are written down as tests, one sentence each. Each name reads as a rule, so the list below doubles as the spec:

```snippet
file: backend/routes/__tests__/starter_files.py
from: async def test_a_new_workspace_gets_every_starter_file_folders_included(
to: test_client: TestClient
```

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/routes/__tests__/starter_files.py      # the whole file, about 5s warm
DEV_ID=tour ./backend/cli/quicktest.sh backend/routes/__tests__/starter_files.py -k "never_overwritten"
```

> **`quicktest.sh`** keeps the app imported in a warm server and forks it for every run, so a test takes about half a second after the first. Its database is an empty one called `quicktest`, inside the stack's Postgres container (`DEV_ID=tour` picks the tour's), and recreated on each run. Your dev data is never touched. [backend/README.md](backend/README.md#while-you-work-the-warm-server) has the details.

## Running Python: in the browser, on a kernel from a pool

The terminal under each file is `Runner.svelte`. Run takes a Pyodide kernel from a pool, runs **what is on screen** (the shared text, not the last save), and streams output into the panel:

```snippet
file: frontend/src/lib/workspace/Runner.svelte
from: export const run = async (
to: runningJob = job;
mark: onRun?.(
mark: kernel.run({
```

The pool keeps one kernel warm and starts the next only when that one is taken. Each run gets a kernel nobody else ran on, so nothing leaks between runs:

```snippet
file: frontend/src/lib/workspace/kernels.ts
from: export const kernelPoolFor = (
to: spare: 1,
```

## Testing plain code: the tests are types beside it

`WarmPool` is in `frontend/src/lib/workspace/pool.ts`, and so are its tests, at the bottom, as **type declarations**. This is the vendored `suede.nests`. `Expect<Invoke<typeof fn, []>, "=", {...}>` says: call `fn` (a helper in `pool.harness.ts`) with no arguments, and its result must equal this value. Vitest runs each one, and a build erases them with every other type. The doc comment above each is the rule it checks:

```snippet
file: frontend/src/lib/workspace/pool.ts
from: declare namespace WarmPool {
to: export type Lazy = Expect<
```

The helper is plain code that drives the real class and returns what happened as a value:

```snippet
file: frontend/src/lib/workspace/pool.harness.ts
from: export const oneSpare = async
to: };
```

```run
cd frontend && npx vitest run src/lib/workspace/pool.ts       # the pool's rules
cd frontend && npm test                                       # every frontend test, about a minute and a half
```

A failure prints the expected value beside the one the helper returned. About a hundred and forty modules under `frontend/src` test themselves this way. To find them, search for `declare namespace`.

As the run starts, the workspace takes a **snapshot** of the files it is about to run ([A snapshot](#snapshots) follows one). The file's own text is read in the same moment, so what is typed while a kernel is on its way is not in that run. When it ends, the workspace writes the run down. That's not a file write, but a transaction of its own (`execute`), sent through the same outbox as every save. It names the snapshot, which is how the tutor can later say "your last run used a different version of stats.py than the one on screen":

```snippet
file: frontend/src/lib/wsfs/snapshots.ts
from: recordExecution: (entry, snapshot, outputs, ok,
to: return { transaction, settled:
```

## Testing a component: snippet tests inside the component

Components carry their tests at the bottom of their own file, as Svelte `{#snippet}`s (the vendored `suede.sweater-vest`). Each snippet renders the component in a pocket and runs a `test(...)` against it. `Runner.svelte` has eleven. This one says every run is shown until somebody asks otherwise:

```snippet
file: frontend/src/lib/workspace/Runner.svelte
from: {#snippet everyRunShown(
to: {/snippet}
```

```run
cd frontend && npx vitest run src/lib/workspace/Runner.svelte          # this component's tests
cd frontend && npx vitest run src/lib/workspace/Runner.svelte -t latest # just the ones whose name says "latest"
```

Under `npm run report` the same snippets run in a real Chromium, and the `capture(...)` calls become screenshots in `frontend/fashion-show.md`. With the stack up, `/vests` in the running app draws every component's tests live.

## And in a real browser

`e2e/browser/` holds scripts that drive the running app in Chromium. Each prints `ok` and `FAIL` lines and exits non-zero on a failure. `run-imports.mjs` checks that every kind of import works and that a run leaves no file behind:

```run
DEV_ID=tour node e2e/browser/run-imports.mjs
```

Before you write one, read [e2e/DRIVING-THE-APP.md](e2e/DRIVING-THE-APP.md). It records the traps that cost an afternoon: the file tree is shadow DOM, Monaco re-indents what you type, and a run's output is a slice, not an element.
