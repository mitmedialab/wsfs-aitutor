# whiteboard

`.board` files open as tldraw (3.14) whiteboards.

| File | What it is |
|---|---|
| `text-records.ts` | `TextRecords`: the board's records as JSON text in the file's shared `Y.Text` -- read back record by record, written as token edits, conflicts settled the same way on every client. Read its header. |
| `board-file.ts` | The file's layout (one record per line, the document record first) and reading it fast: `scan`, `byLines`, and the `Shape` both give. |
| `edits.ts` | A change written as the tokens and entries it changed (`tokenEdits`, `entryEdits`), and merged onto a change it was not read with (`mergeOnto`). |
| `settling.ts` | What people did at once, settled the same way on every client: glued values, entries added at once, commas. |
| `binding.ts` | `bindStore` (tldraw store <-> text records) and `bindPresence` (cursors, over the file room's awareness, in the colors of `../people.ts`, which the board's text beside it draws carets in too). |
| `assets.ts` | tldraw asset store over the workspace's blobs: images are `asset:wsfs-<sha256>`, never base64 in the doc. |
| `desmos.ts`, `shapes/desmos.tsx` | A live, editable Desmos graph shape (double-click to edit). |
| `shapes/math.tsx` | A KaTeX math shape. |
| `steps.ts`, `shapes/steps.tsx` | **Worked steps**: lines of LaTeX, each with a reason, each checked against the line before and marked ✓ ✗ ⚠ ?. The data is keyed by id and ordered by an index value, and removed lines are flagged rather than deleted, so a group can work in one at once (`steps.ts`'s header says why). |
| `mathcheck.ts` | The step checker. It reads a LaTeX subset safely (it has its own reader and never calls `eval`) and compares the two lines by evaluating them, not by doing algebra: expressions at sample points; equations by whether they are multiples of each other, then by their roots along each variable; inequalities by where each is true. A wrong line comes with a reason ("loses a solution: x = 0"). |
| `numberline.ts`, `shapes/numberline.tsx` | **Number line**: open or closed points with labels, and bounded or unbounded intervals, each written as an inequality and in interval notation. You can drag points and interval ends, and they snap to the ticks (Shift snaps to tenths). Points and intervals are keyed by id like steps. |
| `shapes/merged-input.tsx` | The text field both shapes use, for text that other people type into too: it keeps your caret in place when their characters arrive. |
| `operations.ts` | What the tutor can do: read the board as a list of its items (`summarize`), picture it, and edit that list (`edit`). Steps are read with each line's verdict and number lines with each interval's reading. It edits the same way a person would: it types into a line, so a student typing in that line at the same moment keeps their text. |
| `board-edits.ts` | An edit by path (`items[shape:a1].steps[2].latex`) worked out as a change to one item. No tldraw in it, so it is tested here. `BoardView` registers the board with the other open documents (`lib/documents`). |
| `Whiteboard.tsx`, `BoardView.svelte` | The React whiteboard and its Svelte host. |

A board is a text file. It lives in the file's ordinary room, so the server
keeps it and stores its versions like any other file, History restores it,
and its text can be shown beside the drawing (the `{}` button) and edited
there. The design is the JSON tree's (`lib/json`), with tldraw in the
tree's place.

Conflicts are settled by the rules every JSON document here shares
(`lib/json/settle.ts`): merge as deep as both sides agree, and below that
one side wins. On a board only a label's text (`richText` leaves, under
`"text"`) is text: tldraw writes it a keystroke at a time, so two people
typing into one label keep both. Everything else -- colors, positions,
kinds -- is written a whole token at a time, and two people changing one
leave the higher client's.

How the settling handles keyed entries (in `edits.ts` and `settling.ts`;
these were added for the math shapes and apply to every record):

- **Entries, not tokens.** When a change adds or removes object entries,
  it is written entry by entry (`structuralEdits`). A token diff could
  match a new step against a neighboring step that looks almost the same,
  and edit across both.
- **Whole entries added at once never collide.** Two people adding
  different keys at one place both keep theirs. Duplicate keys still count
  as a conflict, for example two `"gone": true` added at once.
- **Inner conflicts first.** A conflict inside another conflict is settled
  before the outer one. Otherwise the outer one can take a whole step out
  over a one-character collision inside it.
- **Glued numbers.** Two clients' digits typed into one number at once
  (`-2` and `-3` becoming `-2-3`) keep the higher client's.
- **Separating commas.** When two entries are added at once to an empty
  object, a comma is put between them.
- **A record that is still broken stays broken.** The board shows it as it
  last read, and anybody can mend it in the text beside the board. It is never
  written again from what one browser remembers: it may be what somebody is
  typing.
- **Writes made before a read.** A page reads the text once per frame,
  so a keystroke can be written from a record this client read before
  somebody else's change arrived. In that case the write is merged three
  ways (`mergeOnto`): last read, this write, and the text now. It then
  carries only this client's change and doesn't undo theirs. Without this,
  a soak whose clients read late lost 77 of 1,829 typed characters.
- **Writes made before a settling.** Two people's changes can meet in a
  record and leave it broken until the next frame settles them. A change made
  in that frame used to be refused, as one to a record somebody is typing by
  hand is, and was put back with nothing to say so: a double-clicked point
  stayed closed. The writer now settles first (`#getSettledLook`).
- **A number line is never quite empty.** A new one's `points` and
  `intervals` each hold one item that is gone already (`pointsJson`), so an
  item is always added after another, with its comma. Into `{}`, two people's
  first points landed side by side with none.

What clearing up may take (in `settling.ts`):

- **Never a shape nobody removed.** Removing a shape while somebody changes
  it leaves pieces of their change behind, and settling clears those away.
  They can land right against another shape, often one just added there, and
  then that shape's line doesn't read either. Clearing up leaves every
  record's start and end alone, wherever the leftovers are
  (`recordsTaken`). Before this rule, `convergesUnderLoad` lost shapes in
  nine sessions of ten. It didn't show, because the board was valid and
  everybody had the same one. The session now also checks that every shape
  nobody removed is there, and that one only one person touched is as they
  left it.
- **Different shapes added at one place are never a collision,** even while
  something else has the list of records broken.

And in `binding.ts`, the tldraw store's changes go to the text **at once**,
through store side effects. They used to go through `store.listen`, which
tldraw calls on the next frame. A remote change arriving within that frame
overwrote the keystroke in the store, and the late write then removed the
remote characters. Both people lost characters, and a tab's view could
differ from the stored file.

`text-records.harness.ts`'s `mathSession` puts 3–6 people in one steps
shape and one number line for 40 rounds, each hearing the others at random.
Every typed character is unique, so the session can count what happened to
each one: kept, erased by somebody, gone with a removed line, or lost.
