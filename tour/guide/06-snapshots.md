# What was on screen: a run, or a question to the tutor
<!-- nav: Snapshots -->

A student presses Run. The output is evidence about the code that ran, so something has to say which code that was: not the newest version of the file, not what the document's host has merged since, but what stood on this screen as the key went down. The same is true of *why does this crash?* A **snapshot** says it. It names, for every file, the version whose text was on screen.

It has to be two things that pull against each other. **Exact**, to the letter, so that the tutor never answers about code the student wasn't looking at. And **durable** without waiting, because nobody should wait for a server before their program runs.

## Taking one

Both go through one function: describe the screen, then submit the description.

```snippet
file: frontend/src/lib/workspace/snapshot.ts
from: export const submitSnapshot = (
to: return { snapshot, files, submission };
mark: takeSnapshot({ resolveDirty: true, origin })
mark: workspace.snapshot(files, { versionsOnScreen
```

`takeSnapshot` goes over the open files in one pass, with no `await` in it. JavaScript runs one thing at a time, so nothing can be typed, and nothing of a classmate's can arrive, between the first file and the last:

```snippet
file: frontend/src/lib/workspace/snapshot.ts
from: for (const [entry, { sharedText, readonly }] of openFiles) {
to: const index = workspace.index();
mark: const { version } = sharedText;
mark: if (!resolveDirty || readonly || (!sharedText.dirty && version !== undefined)) continue;
mark: const transaction = sharedText.send(origin)?.transaction;
```

For each file there are two cases. If a version already says exactly what is on screen, that one is named. If none does, the screen is saved first, and **the save's id is known at once**, before it is sent anywhere, because the browser mints it. That is what makes it possible to be exact without waiting.

"Exactly what is on screen" is a comparison of texts, and not a guess from who typed last. A classmate's keystroke of a moment ago is on this screen too:

```snippet
file: frontend/src/lib/workspace/open-file.svelte.ts
from: get version(): contract.Version | undefined {
to: #disposed = false;
mark: return lineFeeds(shown.payload.text) === room.text.toString() ? shown.version : undefined;
```

Such a save is judged like any other ([A save](#a-save)). It may be applied or kept beside the file, or even be refused. **The snapshot names it all the same**, since it is still what was on screen. That is the reason a save's text is never merged, altered or dropped.

These are the rules as tests. Somebody who may only read can save nothing, so their snapshot names the file's version. That is the one case in which `screen` and `named` may differ:

```snippet
file: frontend/src/lib/workspace/snapshot.ts
from: export type NamesTheScreen = Table<
to: >;
mark: readonly: true
```

## Keeping it: the outbox

The run is recorded in two requests. The snapshot goes as the run **starts**. What it printed (`execute`) goes when it ends, and names the snapshot:

```snippet
file: frontend/src/lib/workspace/recording.ts
from: * What ran is what was on screen
to: model.fire("execution"
mark: submitSnapshot(workspace, snapshot, "run")
```

Neither is waited for. Both are in the outbox from the moment they are made, so they survive a dead network and a closed tab, and are sent until the server answers. The order they arrive in is not promised, and the outbox doesn't try to: the snapshot may get there before the save that it names.

## Naming what hasn't arrived

So the backend must accept a snapshot that names a version it has never heard of. It used to refuse one, and then the run was linked to an older version, which is not what its author saw. Now it keeps the name:

```snippet
file: backend/wsfs/records.py
from: AN ENTRY THAT ISN'T HERE IS LEFT OUT
to: Asked with the workspace locked
```

Whoever reads the snapshot later gets one of three answers for each file: the text, wherever it ended up (a version, kept beside, or refused); "not arrived yet"; and never some other version in its place.

```snippet
file: backend/wsfs/reconstruct.py
from: WHETHER A TRANSACTION WAS ACCEPTED IS NOT THE QUESTION
to: The route is a wrapper
```

A snapshot is cheap. Most files are at the version the server holds, and the logs already say what that was at any moment. So a row holds the workspace's position, and a second table holds only the files that were otherwise on that screen:

```snippet
file: backend/wsfs/models.py
from: class WorkspaceSnapshot(WithMintedID, WithTime
to: NOT `WithPosition`
```

This table says what becomes of a snapshot when there is no connection as it is taken. `save` is where the text it names ended up. Only a browser that loses its own storage loses what was on screen, and then the snapshot says so:

```snippet
file: frontend/src/lib/wsfs/snapshots.ts
from: * A SNAPSHOT ALWAYS REACHES THE SERVER
to: type Exact<Save extends string>
mark: the browser loses the saves
```

## A question waits a little

A run doesn't have to wait, because nobody reads the snapshot until later. A question does: the tutor is about to read the files. So the page waits until the server has the snapshot *and* the saves it names, for fifteen seconds at most:

```snippet
file: frontend/src/lib/workspace/tutor-question.ts
from: const SAVES_WAIT_MS = 15_000;
lines: 1
```

```snippet
file: frontend/src/lib/workspace/tutor-question.ts
from: let snapshotTransaction: string | undefined;
to: const files = await screenFiles;
mark: await saved;
mark: SAVES_WAIT_MS
```

If the server has the snapshot by then and not all of its saves, the question goes, and the tutor is told which file's text has not arrived. If it doesn't have the snapshot, the question goes without the text files. [What the tutor sees](#what-it-sees) goes on from there.

## What proves it

```run
cd frontend && npx vitest run src/lib/workspace/snapshot.ts src/lib/wsfs/snapshots.ts
DEV_ID=tour ./backend/cli/quicktest.sh backend/wsfs/__tests__/records.py
DEV_ID=tour HOLD=3000 node e2e/browser/snapshot-on-screen.mjs   # every save's answer held for 3 s; the run names the screen
DEV_ID=tour SECONDS=60 node e2e/browser/snapshots-exact.mjs     # three people type and run while the host and the backend come and go
```

The last one is the strongest evidence there is for this chapter. Each page records every text its editor drew, with the time. Then every save and every snapshot is read back from the server and compared with what was drawn at that moment.
