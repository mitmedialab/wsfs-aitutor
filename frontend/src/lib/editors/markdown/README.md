# Markdown (`.md`)

A `.md` or `.markdown` file is text in Monaco, like any other, with a preview
beside it: GitHub Flavored Markdown, drawn as GitHub draws it. The preview is
made from the text and never writes it. So everything about the file (its room,
its saves, undo, the tutor's edits) is what it is for any text file.

Three buttons above the file show the text, both side by side, or the preview.
The choice, and what a narrow panel does with it, is `workspace/faces.svelte.ts`,
which the JSON tree beside a `.tree.json` file shares.

The preview can stand for the text, for somebody who only reads, and the tree
can't (`standsForText` in `documents/views.ts`). So with the preview only:
Ctrl/Cmd+Shift+V turns from the text to it and back, a panel too narrow for
both shows one of the two, and the History dialog shows an old version as it
(or as text, and compares as text).

| file | what it holds |
|---|---|
| `render.ts` | the text as HTML, block by block, and what may be in it |
| `math.ts` | `$...$` and `$$...$$`: which dollars are a formula and where it ends, and KaTeX, which sets it, up to a length |
| `alerts.ts` | `> [!NOTE]` and the four others |
| `addresses.ts` | where links and pictures lead |
| `render.worker.ts`, `draw.ts` | `render`, in a worker of the preview's own, given up on after 10 seconds and ended after 30 with nothing to draw |
| `blocks.ts` | which block of a new drawing is which of the last, and lines against heights |
| `together.ts` | the text and the preview scrolled together, and the reader's place kept |
| `pictures.ts` | the workspace's files as pictures |
| `writing.ts` | Enter and Tab in a list, Ctrl/Cmd+B and Ctrl/Cmd+I, in the text editor. Each edits only what differs, so that a classmate's caret stays where it is. Pressed at the end of what is bold, Ctrl/Cmd+B goes on past it, and pressed again, back in |
| `MarkdownView.svelte`, `preview.css` | the preview itself, and how it looks |

All of it is loaded when the first Markdown file is opened, and the preview
when one is first looked at (the worker is about 240 KB, compressed).

## What draws it

[remark](https://github.com/remarkjs/remark) with `remark-gfm`, which follows
GitHub's specification: tables, task lists, strikethrough, bare addresses as
links, footnotes. With it, alerts (`> [!NOTE]`), headings to link to, math, the
HTML that GitHub allows, and code colored by `highlight.js` in the 37 languages
it calls common. Emoji names (`:rocket:`), mentions and Mermaid diagrams are
not drawn. YAML at the top of a file, between two lines of `---`, is shown as
the code it is.

`alerts.ts` is ours because the package for it takes `> [!NOTE] A title` for an
alert, which GitHub shows as a quote. So is the list and bold help in
`writing.ts`: Monaco's own rules for Enter can neither count nor end a list,
and no package for it is made for the Monaco used here.

The tutor's answers and the problem above a file are drawn by `streamdown-svelte`
instead (`components/ai-elements/message`), which is made for text that is
still arriving. For a file it isn't good enough. It splits the text up before
reading it, so what a `<details>` holds lands outside it. It draws `<kbd>`,
`<sub>` and footnotes empty, turns `~one~` into a subscript, blocks links to
other files, and reads the file on the page's own thread.

## What a file may not do

Any classmate can write the file, and so can the tutor, and teachers and admins
open it. Nothing in it may run, load, send, cover the page or leave it without
a click:

- All of a file, its HTML included, is one tree, which `rehype-sanitize` cuts
  down to GitHub's own list of elements and attributes. No styles, no classes
  but the renderer's own, and every id behind `user-content-`.
- What is added after that is the app's own: links, KaTeX (with `trust` off)
  and colors. **Never add a step after the sanitizer that puts the file's text
  in as HTML.**
- Nothing in the preview is painted outside it (`contain` in
  `MarkdownView.svelte`).
- A link to a website opens a new tab, with `noopener noreferrer`. A link to a
  file opens it here, if there is one; a heading in another file is not gone to.
  One to a heading of this file goes there, opening the `<details>` it is in.
- **A picture from a website is not loaded, only linked to.** Loading it would
  tell a server chosen by whoever wrote the file who has it open, and when.
  GitHub has a server of its own ask instead. Put the picture in the workspace.

`render.ts` has the hostile files it is tested with, and
`e2e/browser/markdown.mjs` opens some in a browser.

## Long files

200 KB takes about a second to draw, off the page's own thread, so typing
doesn't wait for it. Drawings come one after another, each of the newest
text, and only blocks that changed are put in the page. A preview rests as long
as its last drawing took, so one that is slow, or is given up on, leaves the
computer half of its time. Nothing is drawn while the preview is behind another
tab. What couldn't be drawn is tried again at the next key, or when the preview
is next looked at.

A short file can also be a very long drawing: a table is filled up to the width
of its first row, a title is on every link that names it. So what comes out is limited too (`MOST` in `render.ts`), by whole
blocks from the top, and the preview says that the rest is left out. It is
counted before each step that could make much of little. The most that is let
through held Chromium up for under half a second when it was measured.

A formula can define commands, and a few of them can say more than memory
holds. One of more than 20,000 characters, or whose commands come to more than
20,000 parts, is shown as a mistake (`math.ts`). The parts are counted as KaTeX
puts them in: its own limit is on how many commands are used, whatever each
comes to.
