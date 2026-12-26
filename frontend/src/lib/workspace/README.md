# workspace

Web workspace for python development that is tolerant to momentary lapses in
the network: the Svelte UI (`Workspace.svelte`, `shell/`, file views, runner,
history) over the wsfs client in `../wsfs`. The tutor's panel is `../tutor`;
the shadcn-svelte components are `../components`.

`Workspace.svelte` lays out the panels and wires these together:

| file | what it holds |
|---|---|
| `Documents.svelte` | the dock in the middle, its double-click-to-maximize tab and its empty state |
| `tabs.ts` | the dock's tabs: opening a file in one, and following the tree and the dock after |
| `open-file.svelte.ts` | one open file: its editor's model bound to its room, and when its text is stored |
| `early-typing.ts` | what is typed into a file before its room has opened: kept, then put into the room once |
| `snapshot.ts` | what the person is looking at, described, and submitted before a run or a question |
| `recording.ts` | every run recorded against a snapshot, its plots stored beside it as blobs; the host's `Model` |
| `going-runs.ts` | what a run has printed so far, kept should its page go before it ends |
| `tutor-question.ts` | a question to the tutor, with the files, runs and board on screen |
| `override.ts` | reads and writes of an open file going through its room |
| `kernels.ts` | the Python kernel pool, the C, C++ and Go runner, and runs out of sight |
| `handles.ts` | what add-ons (`WorkspaceHandle`) and the tutor's code tools (`CodeHands`) may do |
| `activity.ts` | what the person is doing, said to the add-ons as `action` |
| `leaving.ts` | keeping what was typed when the page is hidden or goes, and what is still running |
| `maximized.svelte.ts` | whether the documents have the whole workspace, and what that hides |

`FileView.svelte` is one open file's panel, and mounts its editors itself:

| file | what it holds |
|---|---|
| `FileToolbar.svelte` | the row along the top: history, sync state, and the file's switches |
| `SyncState.svelte` | whether what is on screen is on the server yet, in a word or two |
| `saved.ts` | which words, and when: "Synced" only once the server has answered for all of it |
| `History.svelte` | the file's versions, each saved one with who saved it and how much it changed; a burst of saves is one row until opened |
| `VersionPane.svelte` | the version picked: seen, compared with the file now or another version, or restored |
| `VersionContent.svelte` | one version drawn read-only in the editor its file opens in, or as text |
| `versions.ts` | how a version is named, and how versions are being looked at |
| `DeletedFiles.svelte` | what was deleted, under the file tree, to bring back; the list and the way back are `deleted.ts` |
| `terminal.svelte.ts` | the editor/terminal splitview, and the keys that run the file |
| `faces.svelte.ts` | the text, what is drawn from it (a Markdown file's preview, a JSON tree), or both, and which was chosen last |
| `structured.svelte.ts` | a JSON file settling and offered to the tutor; a drawn file's writes stored |

`FileTree.svelte` is the explorer: the tree, its two strips of buttons, and
uploads and downloads.

| file | what it holds |
|---|---|
| `tree-model.ts` | the tree's state: which entry each row is, and what it announces |
| `tree-sync.svelte.ts` | the tree and the workspace kept in step, both ways |
| `tree-menu.svelte.ts` | the right-click menu, for a row and for the space around them |
| `tree-paths.ts` | how the tree spells paths, which names may not change, and where an upload's paths land |
| `tree-drops.ts` | files and folders dropped on the tree from outside the page, walked into paths and files |
| `transfer.ts` | what crosses the edge with the machine: a download zipped, an upload read as text or bytes |

An upload comes two ways, and both end in the one `receive` in
`FileTree.svelte`. The Upload button (and the menu's) opens the file picker,
and what is chosen lands at the top of the workspace. Files and folders
dragged onto the tree from a desktop or a file manager land in the folder
they were dropped on: a folder's row is that folder, a file's row is the
folder holding it, and the space below the rows is the top. While they are
over the tree, that folder's row is marked (the root marks the whole tree),
by `fileDropsIn` in `../filetree/dropping.ts`. A dropped folder keeps its
shape, empty folders included; it is read with `webkitGetAsEntry()`.
Either way, a name already taken where something lands is numbered
(`main.py` beside a `main.py` is `main-1.py`; a folder's files follow its new
name), each folder is created before what goes inside it, and every file is
created the way a person creates one, holding what it was uploaded with. The
server's limits on a file apply as they do to anything written. A drop is an
upload and nothing more: nobody else is told about it. A read-only panel
offers no Upload and takes no drop: nothing is marked and the pointer says
"none".

`room.svelte.ts` is one file's room: its shared document, joined and left,
and the rule about when it may write the file back.
[SYNCING.md](../../../../SYNCING.md) says how all of it keeps what is typed, and
what must stay true. Beside it:

| file | what it holds |
|---|---|
| `rooms.ts` | every room a workspace holds: opened (and asked for until it is), put down, and told what the stream says |
| `room-types.ts` | what a room is given (provider, host, this machine's copy) and what it answers |
| `room-text.ts` | a shared text made to say something, and typing from before the editor was bound carried in |
| `room-store.ts` | a room's text written back to its file, or kept as a draft when it may not be |
| `room-record.ts` | every update to a room's document, logged for browser checks (development only) |
