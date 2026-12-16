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
| `snapshot.ts` | what the person is looking at, described, and submitted before a run or a question |
| `recording.ts` | every run recorded against a snapshot; the host's `Model` |
| `tutor-question.ts` | a question to the tutor, with the files, runs and board on screen |
| `override.ts` | reads and writes of an open file going through its room |
| `kernels.ts` | the Python kernel pool, the C/C++ runner, and runs out of sight |
| `handles.ts` | what add-ons (`WorkspaceHandle`) and the tutor's code tools (`CodeHands`) may do |
| `activity.ts` | what the person is doing, said to the add-ons as `acted` |
| `leaving.ts` | keeping what was typed when the page is hidden or goes |
| `maximized.svelte.ts` | whether the documents have the whole workspace, and what that hides |

`FileView.svelte` is one open file's panel, and mounts its editors itself:

| file | what it holds |
|---|---|
| `FileToolbar.svelte` | the row along the top: history, sync state, and the file's switches |
| `terminal.svelte.ts` | the editor/terminal splitview, and the keys that run the file |
| `structured.svelte.ts` | a JSON file settling and offered to the tutor; a drawn file's writes stored |

`FileTree.svelte` is the explorer: the tree, its two strips of buttons, and
uploads and downloads.

| file | what it holds |
|---|---|
| `tree-model.ts` | the tree's state: which entry each row is, and what it announces |
| `tree-sync.svelte.ts` | the tree and the workspace kept in step, both ways |
| `tree-menu.svelte.ts` | the right-click menu, for a row and for the space around them |
| `tree-paths.ts` | how the tree spells paths, and which names may not change |

`room.svelte.ts` is one file's room: its shared document, joined and left,
and the rule about when it may write the file back. Beside it:

| file | what it holds |
|---|---|
| `rooms.ts` | every room a workspace holds: opened, put down, and told what the stream says |
| `room-types.ts` | what a room is given (provider, host, this machine's copy) and what it answers |
| `room-text.ts` | a shared text made to say something, and typing from before the editor was bound carried in |
| `room-store.ts` | a room's text written back to its file, or kept as a draft when it may not be |
| `room-record.ts` | every update to a room's document, logged for browser checks (development only) |
