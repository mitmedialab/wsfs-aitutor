# Interactive readings (`.reading`)

A reading is course text with exercises in it — multiple choice,
select-all-that-apply, short answer and code — that a student answers in
place. It opens in `ReadingView.svelte`. The tutor sees the whole reading and
every answer.

## How it works

A `.reading` file is JSON: the reading's text in blocks, with the exercises
among them. **The starter file is the whole reading, with every `answer`
empty.** The student's work is the answers:

- Picking an option, or typing an answer, writes that exercise's `answer` and
  nothing else.
- Pressing **Check** sets its `checked`.

So a student's copy differs from the starter by a line per exercise, one more
once it is checked. The file system stores the starter's text once
(`wsfs_texts`) and each save as the edit from the text before it. A class
working through a long reading therefore costs about a line per answer each,
not a copy of the reading each.

The tutor's view (`describe` in `format.ts`) lists:

- every exercise and its options, with the right ones marked;
- each answer, and whether it is right.

A student can ask "can you help with 1.8?" without explaining anything. The
tutor's document kit (`backend/llms/tutor/document.py`) tells it an
exercise's answer is the student's, never to be filled in. How it hints is
the course's to say, in its `TUTOR.md`, or the default: hint first.

## Writing a reading

Staff hand a reading out as a **starter file** on the activity. In the admin
page, open **Activity settings and files** and pick the activity: add a file
named `something.reading` to its files (or drag one onto the file tree), paste
in its JSON, and add `/activity/something.reading` to the settings' starter
files. `POST /admin/fs/starter_files` does the same from a script.
Each student is given it the next time they open their workspace.

The easiest way to write one is in a workspace:

1. Make a new file `draft.reading`. It opens as an empty reading.
2. Press the `{ }` button in the file's bar to show its JSON beside it.
3. Fill in `blocks`. The reading redraws as you type, and says on which line
   if the JSON has a mistake. Answer the exercises yourself to try them.
4. Empty every `answer` and set every `checked` to `false`. Then copy the
   text into the starter file.

### The format

```json
{
  "title": "Reading 3: Lists",
  "blocks": [
    {
      "id": "intro",
      "kind": "text",
      "text": "## Lists\n\nA list holds values in order:\n\n```\nfruit = [\"apple\", \"pear\"]\n```\n\nThe first is `fruit[0]`."
    },
    {
      "id": "3.1",
      "kind": "choice",
      "prompt": "What is `fruit[1]`?",
      "options": [
        { "text": "\"apple\"", "correct": false, "why": "That is index 0: counting starts at 0." },
        { "text": "\"pear\"", "correct": true, "why": "" }
      ],
      "answer": "",
      "checked": false
    },
    {
      "id": "3.2",
      "kind": "multi",
      "prompt": "Which of these change the list?",
      "options": [
        { "text": "fruit.append(\"fig\")", "correct": true, "why": "" },
        { "text": "len(fruit)", "correct": false, "why": "len only counts." }
      ],
      "answer": "",
      "checked": false
    },
    { "id": "3.3", "kind": "short", "prompt": "What does `len([1, 2, 3])` give?", "expected": "3", "answer": "", "checked": false },
    { "id": "3.4", "kind": "code", "prompt": "Print the last item of `fruit`.", "expected": "print(fruit[-1])", "answer": "", "checked": false }
  ]
}
```

Every block has an `id`, which must be unique within the file; it is shown as
"Exercise 3.1". It also has a `kind`:

| kind     | shows                        | fields                                                       | `answer` holds                 |
| -------- | ---------------------------- | ------------------------------------------------------------ | ------------------------------ |
| `text`   | the reading itself           | `text`                                                       | —                              |
| `choice` | one option to pick (radios)  | `prompt`, `options: [{text, correct, why}]`                  | the option's letter: `"b"`     |
| `multi`  | any options (checkboxes)     | `prompt`, `options: [{text, correct, why}]`                  | letters in order: `"a,c"`      |
| `short`  | a text box                   | `prompt`, `expected` (shown once they check)                 | what they wrote                |
| `code`   | a code box                   | `prompt`, `expected` (shown once they check)                 | their code                     |

**Text** (in `text` and `prompt`) uses a few marks:

- `## ` starts a heading;
- `- ` starts a bullet;
- ```` ``` ```` lines fence a block of code;
- `` `code` `` marks code inline;
- a blank line ends a paragraph.

Nothing else in the text becomes markup: `<b>` shows as `<b>` (`render.ts`).

**Options** are lettered a, b, c… in order. Each option's `why` is shown
beside it when the student checks having picked it. Write a `why` for each
wrong option: it is the hint.

**Checking** marks only what the student picked:

- right picks green, wrong ones red, each with its `why`;
- "Right!" when the picks are exactly the correct ones;
- "there is more to pick" when they are right but too few.

It never shows which options they missed. Short and code answers aren't
graded: Check shows `expected` beside the student's answer, and the tutor can
discuss it. That is drawn in gray, as neither right nor wrong, whatever the
answer: only picks are green or red (`tone` in `format.ts`).

A block that can't be read is skipped, not fatal, and so is a second block
with the same `id`. This covers a missing `id`, an unknown `kind`, or a
non-object.

## Limits, as built

- **The answer key is in the file.** `correct` and `why` ship in the starter,
  so a student who opens the `{ }` text view can read them. A reading is
  practice, not a graded quiz. Keeping the key out of the file would need
  checking on the server, which this does not do.
- Short and code answers are not run or graded. A code answer can be
  copied into a `.py` file and run there.
- Text marks are deliberately few: no images, links or tables yet.

## Files

| file                  | what                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------ |
| `format.ts`           | the `READING` format (which strings merge as text, how a file is read), `verdict`, `tone`, `describe` |
| `render.ts`           | text blocks to escaped HTML                                                                |
| `ReadingView.svelte`  | the editor                                                                                 |
| `format.harness.ts`   | the tests' helpers: answering as the view does, two tabs at once                           |
| `ReadingView.harness.ts` | the view's tests' helpers: a reading with every exercise checked, what Check says       |

The tests are the tables at the bottom of `format.ts` and `render.ts`, and
the snippets at the bottom of `ReadingView.svelte`. They check, among other
things:

- answering changes only that exercise's lines;
- two tabs typing in one answer keep both typings;
- what the tutor is told;
- that only a wrong pick is drawn in red. That one measures colors, so it
  runs in a real browser (`npm run report`), not under `npm test`.

`e2e/browser/reading.mjs` runs the whole thing in a browser, tutor included.
