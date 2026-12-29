# The life of a keystroke
<!-- nav: A keystroke -->

Ada and Ben have `stats.py` open. Ada types `x`. This chapter follows that character until it is on Ben's screen and in the backend's hands. Nothing here makes a version: that is [the next chapter](#a-save), and it happens beside this, not after it.

To watch it, start the stack (`tour/demo.sh up`, then `tour/demo.sh state student-with-notes`) and open the two printed links in two windows, with the same file open in both.

## 1. The editor puts it in the document

Monaco has its own copy of the text, and the file's document has another. `EditorBinding` keeps them equal. What Ada types goes into the `Y.Text`, where it gets an identity: her page's client id, and how many characters that page had typed before. That pair names the character for good, in every copy of the document.

```snippet
file: frontend/src/lib/editors/code/binding.ts
from: * - **THE EDITOR SAYS WHAT THE TEXT SAYS after every change to it
to: * - **ITS LINES END WITH LINE FEEDS,**
```

The room notices each change that didn't come from the backend. From here on `RoomStore` knows that something is on this screen that may be nowhere else:

```snippet
file: frontend/src/lib/workspace/room.svelte.ts
from: this.doc.on("update", (_: Uint8Array, origin: unknown
to: if (opened === undefined) return;
mark: this.#roomStore.noteChange(transaction)
```

Two more things hear the same update. `y-indexeddb` writes it to this computer's copy ([`collaborator.ts`](frontend/src/lib/workspace/collaborator.ts)), so it outlives the tab. And the editor tells the workspace that somebody typed, which starts the clock for a save.

## 2. The provider sends it to the host

`HocuspocusProvider` is the browser's half of Hocuspocus. It listens to the document and sends each update on the websocket. The app adds a thin layer around it, whose whole job is to be let in and to come back:

```snippet
file: frontend/src/lib/workspace/collaboration/hocuspocus.ts
from: const askAgain = (reason = "") => {
to: };
mark: if (OVER.has(reason)) return told.over();
mark: "token-expired"
```

The provider also counts what the host has not acknowledged, and that count is the answer to "does the host have everything on this screen?" The rest of the page asks it often:

```snippet
file: frontend/src/lib/workspace/collaboration/hocuspocus.ts
from: get hasAll() {
to: awareness: provider.awareness,
```

## 3. The host merges it, and sends it on

Hocuspocus applies the update to its copy of the document and sends it to everybody else in the room. That is stock Hocuspocus, and there is no code of ours in it. Ours is around it. Each change is counted, and the time noted:

```snippet
file: hocuspocus/src/documents.ts
from: document.on("update", (_update: Uint8Array, origin: unknown) => {
to: this.#takeIn(document, { updates, includes }, 0);
mark: kept.changes += 1;
mark: if (isTyping(origin)) kept.typedAt = Date.now();
```

If Ada may only read, Hocuspocus drops what she sends (`connectionConfig.readOnly`, set from her token). Her editor doesn't let her type in the first place.

## 4. Ben's page shows it

His provider applies the update to his document, and his binding makes his editor say what the text says. If both typed at the same place at once, both characters are kept, and every copy puts them in the same order. Yjs decides which comes first from their identities, so no copy has to ask.

His own page had nothing to do with that character, and yet it now counts as something on his screen that the backend may lack. That is on purpose. If Ada's page and the host both died in the next second, Ben's page would be the only place that has it ([When things go wrong](#failures)).

## 5. The host gives the document to the backend

Hocuspocus calls `onStoreDocument` once nobody has typed for a second, and after five seconds if they go on. Those times and four others are all in one place:

```snippet
file: hocuspocus/src/documents.ts
from: export type Timing = {
to: /** How many writes that were made in a document are remembered
```

`#store` sends the state of the document, its text, and what it took in. One word in it decides whether this may become a version: `quiet`.

```snippet
file: hocuspocus/src/documents.ts
from: const what: Store = {
to: const { changes } = kept;
mark: quiet: isQuiet && kept.writes.size === 0 && isWhole(document),
mark: loader: kept.loader,
```

**While people type, the state is stored and no version is made.** Once they pause, the backend judges the text. [A save](#a-save) shows that judgment, beside the judgment of Ada's own save, which has usually arrived by then.

If the backend doesn't answer, the host keeps the document and tries again: after a second, then two, then four, up to every 30. It puts no document down that the backend doesn't have, whoever has left:

```snippet
file: hocuspocus/src/documents.ts
from: beforeUnloadDocument: async ({ document }) => {
to: /**
mark: if (!this.#isUnstored(document) && kept.making === undefined) return;
```

## Carets

A caret is not part of the document. Each page announces its own as **awareness**, a small message with a position, and a name if the person gave one. The color is worked out from the client id. The host passes the message on and stores nothing. A caret goes when its page does, or half a minute after a page that died without a word.

```run
DEV_ID=tour node e2e/browser/code-cursors.mjs     # two tabs see each other's carets and selections
DEV_ID=tour PEOPLE=3 node e2e/browser/storm.mjs   # three tabs, every kind of file, random edits; all screens agree in the end
cd hocuspocus && npm ci && npm test               # the host with real browsers' code, against a small model of the backend
```
