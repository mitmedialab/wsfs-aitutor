# documents

People work in the editor that suits the thing they are making: cards to
flip, a grid to click, cells to run, a board to draw on. Every one of those is
a **file of JSON text** underneath, shared live in the file's room and kept in
its history, and the editor is a view of that text. Models are good at
exactly that text. So the tutor works on the same document the person does,
as text, and also sees what the person sees.

| Format | File | Editor | Model it writes through | Text (merges by character) |
|---|---|---|---|---|
| Flashcard deck | `.cards` | `lib/editors/cards` -- edit and study (retrieval practice, Leitner boxes) | `JsonDocument` + `DECK` | title, about, a card's front, back, hint |
| Beat | `.beat` | `lib/editors/beat` -- a step sequencer locked to a scale | `JsonDocument` + `BEAT` | title, a track's name |
| Circuit | `.circuit` | `lib/editors/circuit` -- a DC breadboard, solved live (current, voltage, glow, shorts) | `JsonDocument` + `CIRCUIT` | title, notes, a part's label |
| Molecule | `.molecule` | `lib/editors/molecule` -- a model kit: atoms, bonds, formula, valence, Lewis view | `JsonDocument` + `MOLECULE` (+ `Tidier`) | name, notes |
| Reading | `.reading` | `lib/editors/reading` -- course text with exercises (choice, select-all, short, code) answered in place; [how to write one](../editors/reading/README.md) | `JsonDocument` + `READING` | each exercise's answer |
| Linear transformation | `.matrix` | `lib/editors/matrix` -- a 2x2 matrix as what it does to the plane: drag î and ĵ, watch vectors, eigenvectors and det, with the NumPy that checks it; [README](../editors/matrix/README.md) | `JsonDocument` + `MATRIX` | title, notes, a vector's label |
| Notebook | `.ipynb` | `lib/editors/notebook` | `NotebookText` | a cell's source |
| JSON | `.tree.json` (a plain `.json` is text) | `lib/json` -- text and tree | `StructuredEditor` (+ `JsonDocument` for the tutor) | every string |
| Settings | a file the app acts on, at a workspace's root, whose watched list gives a schema (not by name) | `lib/editors/settings` -- a form drawn from the schema, saying whether the file is in effect | `JsonDocument` + `PLAIN_FORMAT`, through schemer's model | every string |
| Whiteboard | `.board` | `lib/editors/whiteboard` -- tldraw | `TextRecords` | a label's text |

A Markdown file is not one of these: it is text, which the tutor reads and
edits as text, with a preview beside it
([markdown/README.md](../editors/markdown/README.md)). Like the tree of a
`.tree.json` file, the preview is a row of `BESIDE` in `views.ts`.

Everything else in a document -- a number, a flag, a step, which box a card
is in -- one side wins when two people change it at once, and removing beats
changing. A molecule's bonds name atoms in another list, which the text's
merge cannot see: a bond to an atom somebody removed at the same moment, or a
second bond between one pair, is ignored when read and tidied out of the file
once it is quiet (`lib/editors/molecule/tidy.ts`). The rules are `lib/json/settle.ts`; each format only says what is
text (its `Policy`).

Nobody's undo takes back a tidy, a settle or anybody else's edit. Each undo
history has only its own writes: a structured editor's and the tutor's ("Undo
the tutor's change"), both a `History` (`lib/json/history.ts`), and the text
editor's beside them, whose Ctrl+Z goes through `lib/editors/code/undo.ts` rather
than Monaco's own stack, which undoes at stale offsets once anything lands
above the caret. So what a tidy took out never comes back by an undo.

A `History` takes a change back by an edit like any other, and only where the
text still says what the change left. Where somebody has written there since,
nothing is written, and the editor says so: otherwise an item would go from
around their words, or an old number would come back beside their new one. The
next undo then takes back the change before it. What others wrote anywhere else
doesn't matter, not even in the item beside it. Redo goes by the same rule.
The last hundred changes can be taken back.

Which service shares a document live, and what a replacement for it has to
provide, is in `COLLABORATION.md` at the top of the repository; how a room
keeps work through a lost network is in `lib/workspace/room.svelte.ts`.

## For the tutor

`registry.svelte.ts` holds the documents open in this tab. Each gives:

- `text()` -- the file's JSON, as it is now;
- `describe()` -- the document in words, as its editor shows it;
- `picture()` -- what the person sees, as an image (`html-to-image`);
- `edit(edits)` -- changes by path (`cards[2].back`, `tracks[0].steps[4]`):
  set, insert, add, remove, move, carried out through the format's own
  model, so they merge with the person's typing like a second person's and,
  for a `JsonDocument`, can be taken back on their own ("Undo the tutor's
  change").

A question asked with such a document on screen carries all three in the
document's `EditorView` (`model_text`, `description`, `picture_sha256`;
`lib/tutor/screen-files.ts` builds them), the picture stored as a blob and
named by its hash. Every document on screen goes. The tutor is told what each
is and how big, and is sent small ones whole, in words and as their text, within one budget for them all
(`backend/llms/tutor/screen.py`). It reads a larger one with `read_file`, as
the document was when they asked, and with `picture: true` sees the picture.
It is also offered `view_document` (as it is now, with a fresh picture) and
`edit_document` (the document's kit, `backend/llms/tutor/document.py`). Those
two are carried out in the browser by `lib/tutor/tools.ts`, on the open
document their `file_path` names: with none, the only document on screen,
else the focused one (`resolveFilePath` in `lib/tutor/screen-files.ts`).
A whiteboard is a document here like the rest: its `text()` is the list of its
items, since its file is the drawing tool's own records
(`editors/whiteboard/operations.ts`). What is on screen decides only which
tools the one tutor has ([TUTOR.md](../../../../TUTOR.md#one-tutor)).
`edit_document` is left out where the activity says the tutor changes
nothing.

## A new format

Each format has a folder of its own under `lib/editors/`
([editors/README.md](../editors/README.md)). `lib/editors/reading` is a small,
recent one to copy.

1. A `Format<T>` (`lib/json/document.ts`): its policy (what is text), the
   lists it keys by `id`, an empty document, and a tolerant `read`.
2. An editor over an `OpenDocument` (`open-document.svelte.ts`), which opens
   the text, registers the tutor's handle, begins an empty file and lets it
   all go. The editor draws `view.value` and writes only through
   `view.doc.edit`. Around it:
   - `use:view.root` on its outermost element;
   - `use:view.fields.edit={["title"]}` on each text box, or
     `{["cards", card.id, "front"]}` for an item's: the box then shows and
     types that string, and keeps what others type in it
     (`text-fields.ts`);
   - `<TextProblem {view} ... />` at its top, which says when the text does
     not read, and `<UndoTutor {view} />` among its buttons;
   - `doc.placeOf("cards", id)` for where an item is, each time it is
     written to: never an index the page was drawn with.
3. A row in `VIEWS` (`views.ts`) deciding it by name and naming its editor,
   which `FileView.svelte` mounts beside the file's text, and the History
   dialog mounts `readonly` with `preview` to show an old version; a paragraph in
   `document.py`'s kit saying what its JSON means (what it is, not how to
   teach with it: that is the course's `TUTOR.md`). Add the new
   extension to the names pinned under `chooseView` there.
