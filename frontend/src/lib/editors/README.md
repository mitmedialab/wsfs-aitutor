# editors

One folder per editor. `FileView.svelte` (`lib/workspace/`) picks which editor
a file opens in, by its name:

- the structured formats, through the `VIEWS` table in
  `lib/documents/views.ts`;
- a file the app acts on, at a workspace's root, as a form: decided by the
  workspace's watched list rather than by the name alone
  ([settings/README.md](settings/README.md));
- Monaco for any other text file, with something drawn from the text beside it
  for the names in the `BESIDE` table there: a Markdown file's preview, a
  `.tree.json` file's structure;
- a binary file, such as an image, is previewed rather than edited.

| folder        | opens                    | what it is                                                                                           |
| ------------- | ------------------------ | ---------------------------------------------------------------------------------------------------- |
| `code/`       | any other text file      | Monaco, with Python intellisense from basedpyright in a worker ([README](code/README.md))            |
| `markdown/`   | beside a `.md`           | what the Markdown says, as GitHub draws it, and help writing it ([README](markdown/README.md))       |
| `notebook/`   | `.ipynb`                 | Jupyter notebooks, cells run in the browser ([README](notebook/README.md))                           |
| `whiteboard/` | `.board`                 | tldraw, with math checking, number lines and Desmos                                                  |
| `cards/`      | `.cards`                 | a flashcard deck: edit and study (Leitner boxes)                                                     |
| `beat/`       | `.beat`                  | a step sequencer locked to a scale                                                                   |
| `circuit/`    | `.circuit`               | a DC breadboard, solved live                                                                         |
| `molecule/`   | `.molecule`              | a molecular model kit: atoms, bonds, formula, valence                                                |
| `reading/`    | `.reading`               | course text with exercises answered in place ([README](reading/README.md))                           |
| `matrix/`     | `.matrix`                | a 2x2 matrix drawn as what it does to the plane, with the NumPy beside it ([README](matrix/README.md)) |
| `settings/`   | a watched file, with a schema | a file the app acts on, as a form drawn from its JSON Schema, saying whether it is in effect ([README](settings/README.md)) |

Every editor's file is shared live and kept in history. The tutor sees what
is open, through the tutor tools in `backend/llms/tutor/`.

The structured editors (cards to settings, plus the notebook and the
whiteboard) are views of a file of JSON text:
- [documents/README.md](../documents/README.md) covers how that works, what
  merges as text when two people edit at once, and **how to add a new format**.
- `reading/` is a small, recent one to copy.

What isn't an editor stays beside this folder:
- `json/`: the JSON text engine the structured editors share, and the tree
  beside a `.tree.json` file.
- `documents/`: the tables of editors, what every structured editor does the
  same way (`open-document.svelte.ts`, `text-fields.ts`), and the registry of
  open documents the tutor reads.
- `workspace/`: the page the editors sit in.
