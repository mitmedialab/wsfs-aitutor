# Whiteboards and documents: one set of tools
<!-- nav: Whiteboards -->

```video
name: student-works-on-a-board
poster: 38.5
caption: The student works an equation on a whiteboard, and the board marks the third line wrong. The tutor asks about that line, then offers a note beside the steps. The student applies it, corrects the line, and the mark turns green.
```

Try it with `tour/demo.sh state student`: press New file, name it `algebra.board`, press Steps, and type `2x + 3 = 7`, `2x = 4`, `x = 3`. Then ask *Where did I go wrong in my steps?* and *Put a note next to my steps to check line 3*.

Flashcards, a beat, a circuit, a notebook, a matrix and a whiteboard are all **documents**: JSON in a file, with an editor made for it. The tutor needs three tools for all of them, and one is the `read_file` it has anyway:

| Tool | Where | What |
| --- | --- | --- |
| `read_file` | server | the document as the student had it when they asked, in words and as JSON; with `picture: true`, also as they saw it |
| `view_document` | browser | the same, as it is now |
| `edit_document` | browser | a card with changes by JSON path, for the student to apply |

What differs from one format to the next is a paragraph telling the tutor how to read it. Here is the whiteboard's:

```snippet
file: backend/llms/tutor/board.py
from: FORMAT = """
to: line."""
```

> **It wasn't always so.** Whiteboards came first and had six tools of their own, and documents had a separate `read_document`. Folding them together took the fixed part of a prompt with a board on screen from 20,530 characters to 14,131. With a board beside a document, it went from 25,130 to 14,626. On the 13 live scenarios, run with the decider and without, the same number of runs failed a check before and after: 6 of 26.

## Reading: what the editor had, not the file

`read_file` answers for a document on screen from what the question carried. Asked for lines or an older version, it reads the file like any other:

```snippet
file: backend/llms/tutor/screen.py
from: async def read_file(
to: return contents.read(file, bool(tool_input.get("picture")))
```

A whiteboard has one twist. Its file holds the drawing library's own records, which mean nothing to a reader. So its editor makes a list of its **items**, and that list is the text the tutor reads and edits. An item reads the way it is written: `{"type": "math", "latex": "x^2"}` in the list is what you'd insert to add one.

Each editor registers the same few functions when it opens, and the tutor's tools know nothing else about it. This is the board's:

```snippet
file: frontend/src/lib/editors/whiteboard/BoardView.svelte
from: documents.register({
to: });
mark: tutorsBoard
```

Most of them come from `tutorsBoard`: the board's `text`, what is wrong with some edits (`problemWith`), and `edit`, which makes them.

## Changing: by path, by id

A board's items are named by id, `items[shape:a1].latex`. They're listed by where they are on the board, so a number would point at something else once an item moved. `planEdit` turns one edit into a change to one item, or says why it can't:

```snippet
file: frontend/src/lib/editors/whiteboard/board-edits.ts
from: export const planEdit =
to: changedFields(item, { ...item, ...edit.value })
mark: not its number
```

The drawing library isn't imported there, so it's tested as a table. These are its refusals:

```snippet
file: frontend/src/lib/editors/whiteboard/board-edits.ts
from: export type Refusals = Table<
to: >;
```

The refusals matter because of **when** they're found. `problemWith` runs before the card is drawn. The tutor hears what is wrong and tries again, and the student never sees a card that can't be applied:

```snippet
file: frontend/src/lib/tutor/tools.ts
from: problemWith
lines: 12
```

Apply then makes the changes through the editor, as a person would. They reach everybody else on the board, and one Ctrl-Z takes them all back. On a board, if one of them can't be made, none is.

### Not over the student's own work

A card can wait. While it does, the student may rewrite the very line it would change, and Apply must not write over that. So a card on a board carries a **stamp**: a hash of what its edits would write over, as it was when they were offered. If that has changed by the time Apply is pressed, nothing is made, and the student is told to ask again. Moving an item doesn't count, because where it is isn't what it says.

```snippet
file: frontend/src/lib/tutor/tools.ts
from: export async function editDocument(
to: Ask the tutor again."
mark: handle.stampOf
```

`problemWith` guards the time before that, between the tutor reading the board and offering the change. If the student changed the item meanwhile, the tutor gets the item as it now is and has another go.

If you write an editor of your own, `stampOf` is optional. Without one, a card is applied to whatever is there.

```run
cd frontend && npx vitest run src/lib/editors/whiteboard/board-edits.ts
DEV_ID=tour node e2e/browser/board-edits.mjs      # every kind of edit on a real board, no model
DEV_ID=tour ./backend/cli/quicktest.sh backend/llms/tutor/__tests__/documents.py
```

## When two people change it at once

A document's text is shared like any other file's, character by character, and that alone can leave JSON that doesn't read. Two people set one number, and `10` becomes `2030`. So every browser **settles** the text by one rule, without asking anybody, and all of them make the same choice:

```snippet
file: frontend/src/lib/json/settle.ts
from: * THE RULE: merge as deep
to: *   else
```

Settling works by deleting what lost, so it must never delete more than that. What is left of a removed shape can lie right against a shape somebody has just added, and then neither reads. An item that is whole is found by its brackets and left alone:

```snippet
file: frontend/src/lib/json/whole-objects.ts
from: * Objects that read whole
to: */
```

> **A test can pass and prove nothing.** This rule was first tested on a whiteboard with made-up shapes that began with their `id`. Real shapes begin with `x`. The tests passed, the rule never applied on a real board, and a simulated class of three lost 59 shapes in two hours. The test shapes are now written as the drawing library writes them. Give your own tests what the app really makes.

```run
cd frontend && npx vitest run src/lib/json/settle.ts
cd frontend && npx vitest run src/lib/editors/whiteboard/text-records.ts   # people drawing at once, going away and coming back
```

## What every editor does the same way

Cards, beats, circuits, molecules, matrices and readings each draw something different over the same work: open the text, keep the text boxes in step with it, tell the tutor what is open, and let it all go. That is one class, and an editor begins with it:

```snippet
file: frontend/src/lib/documents/open-document.svelte.ts
from: * A document open in its editor
to: */
```

To add a format of your own, follow "A new format" in [frontend/src/lib/documents/README.md](frontend/src/lib/documents/README.md). [Add a feature](#your-feature) shows one, the matrix editor, start to finish.
