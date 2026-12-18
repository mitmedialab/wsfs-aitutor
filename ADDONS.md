# Add-ons

An add-on is an experiment that runs beside the workspace without changing
`Workspace.svelte`. It hears what the person does, and it can put a banner
above the workspace, take the assistant's place with a panel of its own, ask
the tutor a question, open files, mark lines, and run code out of sight.

The code is in [`frontend/src/lib/addons/`](frontend/src/lib/addons/), and two
small examples are in [`examples/`](frontend/src/lib/addons/examples/):

- [`logger.ts`](frontend/src/lib/addons/examples/logger.ts) prints every
  event to the console.
- [`nudge.svelte.ts`](frontend/src/lib/addons/examples/nudge.svelte.ts) shows
  a banner after a quiet spell, and asks the tutor for a hint when the banner
  is clicked.

## Trying the examples

In development (`./dev.sh`, or `npm run dev` in `frontend/`), add
`?addons=` to the workspace's address:

```
/app/?addons=logger,nudge
```

The names are the keys of `EXAMPLES` in
[`examples/index.ts`](frontend/src/lib/addons/examples/index.ts). In the
development build, the nudge waits 30 seconds instead of its usual two
minutes. The parameter does nothing in a production build.

## Writing one

An add-on is an object. Only `attach` is required:

```ts
import type { WorkspaceAddOn } from "$lib/addons";

export const tally = (): WorkspaceAddOn => ({
  attach: (workspace) => {
    let runs = 0;
    const stop = workspace.on("runEnd", ({ path, ok }) => {
      runs += 1;
      if (!ok && runs >= 3) void workspace.tutor.ask(`Why might ${path} keep failing?`);
    });
    return stop; // undo everything attach did: listeners, timers
  },
});
```

`attach` is called once, when the workspace is ready. The function it returns
is called when the workspace closes. An add-on that throws while attaching,
detaching or listening is reported to the console and left out; the
workspace carries on.

To turn it on, either:

- **during development:** add a line to `EXAMPLES` in
  [`examples/index.ts`](frontend/src/lib/addons/examples/index.ts) and open
  `/app/?addons=tally`; or
- **in a deployment:** pass it to the workspace in
  [`routes/app/+page.svelte`](frontend/src/routes/app/+page.svelte), as
  `addons={[tally()]}` on `<WorkspacePane>`. The page already passes the
  development ones there.

### What it can hear: `workspace.on(event, listener)`

Each call returns a function that stops the listener.

| Event | Said when | With |
|---|---|---|
| `action` | the person does anything: types in a file (`edit`), types to the tutor (`prompt typing`), asks (`asked`), starts a run (`run`), opens, switches or closes a tab (`panel opened`, `panel active`, `panel closed`), or clicks, presses a key or scrolls anywhere in the workspace (`interaction`, at most every two seconds) | `{ kind, what }` |
| `runEnd` | a run in a file's terminal ends | `{ entry, path, ok, because? }` |
| `fileOpen` | a file opens in a tab of its own | `{ entry, path }` |

New kinds of `action` may be added, so ignore any kind you do not know.

### What it can do: the `WorkspaceHandle`

| | |
|---|---|
| `readFileOnScreen()` | the first file on screen and its current text: `{ entry, path, text }`, or `undefined` |
| `tutor.ask(prompt, context?)` | ask the tutor as if the person had asked, with every file on screen, as their own question carries them; `context` goes to the tutor but is not shown in the chat |
| `open(path)` | open a file, or bring its tab forward |
| `highlight(path, from, to, ms)` | open a file and mark lines `from` to `to` for `ms` milliseconds; resolves to a function that clears the mark early |
| `run(path, inputs, ms?)` | run a file as it is on screen, without showing the run or recording it; `input()` is answered from `inputs` |
| `settle(ms?)` | store anything typed but not yet saved, and wait for the server to answer, for at most `ms` milliseconds |

### What it can show, and change

| Field | |
|---|---|
| `banner?: Snippet` | drawn above the workspace, under its own notices, for as long as the add-on is attached; when there is nothing to say, draw nothing |
| `aside?: Snippet<[AsideHandle]>` | a panel drawn in the assistant's place; the file tree is then fixed (nothing can be created, renamed, deleted, uploaded or downloaded), and only the first add-on that has an aside gets the panel |
| `readonly?: (path) => boolean` | open matching files read-only; this is decided when each file opens |
| `downloadable?: boolean` | `false` stops the workspace being downloaded as a copy; if left out it is `true`, unless the add-on has an `aside` |

A snippet can be written in the page that creates the add-on
(`{#snippet banner()}…{/snippet}`). An add-on written in TypeScript can turn
a component into one with `createComponentSnippet(Component, props)`, as the nudge does with
[`NudgeBanner.svelte`](frontend/src/lib/addons/examples/NudgeBanner.svelte).
To change what the banner shows, keep the state in a class with `$state`
fields and pass the class to the component.

## Testing one

[`fake.ts`](frontend/src/lib/addons/fake.ts) gives a handle with no workspace
behind it. You say events to it as the workspace would, then read back what
the add-on asked for (`prompts`, `openedPaths`, `highlights`):

```ts
const { handle, say, prompts } = fakeWorkspace();
const detach = myAddOn().attach(handle);
say("action", { kind: "edit", what: {} });
```

Vitest only collects this repository's two kinds of tests; a plain
`.test.ts` file is not run:

- **Tests written as types**, beside the code, in a `declare namespace`.
  The functions they call go in a `*.harness.ts` file. See `logger.ts`, and
  `nudge.svelte.ts`, which runs on a fake clock.
- **Component tests written as snippets**, inside the `.svelte` file. See
  `NudgeBanner.svelte`.

Run them with `npx vitest run src/lib/addons` from `frontend/`.

## Data of its own: a backend router

An add-on that needs to keep data on the server gets a router of its own,
next to the existing ones. **The backend has no code for this yet**; this is
where it would go.

1. **A router:** a new file such as `backend/routes/addons/idle_nudge.py`,
   holding a FastAPI `APIRouter` with its own prefix
   (`/addons/idle-nudge`). [`backend/routes/desmos.py`](backend/routes/desmos.py)
   is a small router to copy the layout from. For the signed-in user and a
   database session, use `UserIDDependency` and `DBSessionDependency` from
   [`backend/routes/dependencies.py`](backend/routes/dependencies.py), as
   [`backend/routes/user.py`](backend/routes/user.py) does.
2. **Including it:** add one `app.include_router(...)` line in
   [`backend/main.py`](backend/main.py), beside `desmos.router` and the
   others.
3. **A table, if it needs one:** add a model under
   [`backend/database/models/`](backend/database/models/), import it in
   `all.py`, and generate a migration with `backend/cli/generate-migration.sh`.
4. **Calling it from the add-on:** run `npm run api` in `frontend/` to
   regenerate the typed client in `src/lib/client`, then call the new
   operation from `attach` or from the add-on's own component.

An add-on that records what people do is collecting their data. Ask before
recording, keep only what the experiment needs, and keep it on your own
server. Never commit that data to a repository.
