# Settings: the files the app acts on, as forms

Some files are settings the app acts on: a file the app names, at the root of
every workspace of one kind, such as an activity's `settings.json`. A write to
one sets off app code that makes what it says true elsewhere, once the server
has checked it. See "Files the app acts on" in
[FILESYSTEMS.md](../../../../../FILESYSTEMS.md). Such a file opens here, as a
form drawn from its JSON Schema, with its text beside it when asked (the `{ }`
button in the file's bar).

## When a file opens as a form

`FileView.svelte` asks the workspace's watched list (`watched.svelte.ts`):

- the file is at the workspace's root;
- the list names it (`GET /wsfs/workspaces/{id}/watched`);
- the list gives it a `schema`.

The name alone decides nothing: a `settings.json` in a student's own work is
just text. The list is fetched once per workspace, for the tab, when a file
of it is first opened. A file at the root waits for it (a few seconds at
most) before it is drawn as anything. A file that has an editor of its own
(a `.cards`, a `.board`) never asks.

## Editing

The form is suede.schemer (`frontend/suede.schemer`, vendored), with its
`minimal` theme in the app's colors, so it follows the app's light and dark.

Every change goes into the file's shared text through the JSON engine
(`JsonDocument` with `PLAIN_FORMAT`: every string is text). `DocumentModel`
(`model.svelte.ts`) is schemer's model with its four writes (`set`,
`remove`, and the array buttons' `insert` and `removeAt`) carried into the
document:

- one field's change is the smallest edit to the text;
- typing in a field is typing in the text, so two people (in the form, or one
  in the form and one in the text) keep both their typing;
- a value whose place isn't in the file yet is added under the nearest part
  of its path that is;
- an empty file becomes `{}` at the first change.

The form's data is a copy of the document's value, read again after every
change, whoever made it.

The form is read-only when the file is read-only for the person. It is also
read-only while the text doesn't read as JSON: the form says on which line,
offers "Show the text", and shows the file as it last read cleanly.

## Where the file stands

The top of the form says it, from the list:

| The list says | The form says |
|---|---|
| `in_effect` is `current` | "In effect: the version of" when it took effect, in the person's time |
| `looked_at` isn't `current` | "Not in effect yet: checking it now." |
| the server looked at `current` and something blocks it | "Not in effect yet: what is marked below has to be fixed first." |
| `current` is null | "Not in effect yet: it hasn't been saved." |

Unless the version the file holds is in effect, it also says since when the
one that is in effect has been.

Each problem is shown at its field: the server's JSON pointer (`/tags/1`)
is the form's path (`tags.1`), and `model.element` finds the field
(`pointers.ts`, `problems.ts`). A problem about the whole file (`""`), or
about a part the form doesn't draw, is listed at the top. A problem that
doesn't block is a note, and looks like one. While a check is on its way,
the last check's problems stay, faded.

The list is fetched again when the form opens, and after any change to the
text: a second or so later, then every second while the file is still on its
way (written and not saved, or saved and not checked), up to ten times.

## Files

| file | what |
|---|---|
| `SettingsView.svelte` | the editor, and its tests |
| `model.svelte.ts` | `DocumentModel`: schemer's model, writing into the file's text |
| `watched.svelte.ts` | `WatchedFiles`: a workspace's watched list, fetched and followed |
| `problems.ts` | where a file stands, in words; problems put at their fields |
| `pointers.ts` | JSON pointers, form paths and the engine's segments, each to the other |
| `*.harness.ts` | what the tests are handed |

The tests are the snippets at the bottom of `SettingsView.svelte` (the
form drawn with a file's values; an edit through it changing the text, and
only there; another person's edit showing; an empty file; problems at their
fields and at the top; notes; read-only; text that doesn't read; following a
write until it is checked), and the tables at the bottom of the other files.
They use a made-up activity's settings (`SettingsView.harness.ts`). On the
dev server each snippet is a page under `/vests/`.

Which files open as the form is `FileView.svelte`'s to test, and it does so
on pages only (it mounts the code editor): `aWatchedFileOpensAsAForm` and
`theNameAloneIsText`.

## Limits, as built

- A key with a `.` in it can't be named by the form's paths, so its problems
  are listed at the top rather than at its field.
- The tutor isn't offered the form as a document to read or edit; it sees the
  file as it sees any plain `.json` file.
- When somebody else's typing lands in the field the person is typing in, the
  field takes the merged value and its caret goes to the end.
- What a field looks like and how it is chosen is schemer's: a `str | None`
  field, for one, is a choice between a string and a null.
