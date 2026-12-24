# Setting up the tutor

For course staff. How the tutor teaches is up to you. You write it in
`TUTOR.md`, and set what it may do in `settings.json`.

## Where to write

- `/course/TUTOR.md` is for the whole course. It **replaces** the built-in
  teaching instructions.
- `/activity/TUTOR.md` is for one activity. It is **added** after the
  course's, and wins where the two differ.

Beside the settings on the admin page, "What the tutor is told about teaching"
shows the result. Students can read both files, so don't put answers in them.

## What the tutor already knows

You don't need to explain these in `TUTOR.md`:

- which files the student has, which are open, and where their cursor is;
- what their programs printed;
- how this workspace works: that programs run in the browser, what is
  available in each language, and that work saves itself
  ([the page students see](/app/platform/)).

## What it can do, and when

The tutor doesn't have the same tools for every question. They depend on your
settings and on what the student has open. So write what you want ("show the
idea on the whiteboard, if one is open"), not the names of tools.

| It can | When |
| --- | --- |
| Read files and their history, search them, read what a run printed, point at lines | always |
| Suggest a change to a file, or a new file | `changes` is not `never` |
| Read a whiteboard, notebook, deck of cards or other drawn document as the student sees it | one is open |
| Change that document | one is open, and `changes` is not `never` |
| Draw a graph in the chat | a whiteboard is open |
| Run Python of its own, to check something or draw a figure | `runs_code` is on |
| Keep notes on the student | `notes` is on |

It doesn't run the student's program for them. It reads what their own runs
printed.

## The settings

These go under `tutor`, in `/course/settings.json` or
`/activity/settings.json`. An activity's setting wins over the course's.

| Setting | What it decides |
| --- | --- |
| `changes` | `never`: the tutor can only describe a change. `offer`: it suggests each change on a card the student applies or dismisses. `offer_or_apply` (the default): the same, or it makes the change at once if the student turned on "Edits on". |
| `runs_code` | Whether it runs Python of its own. On unless you turn it off. |
| `notes` | Whether it keeps notes on each student, which the student can read. On unless you turn it off. |

`changes` covers whiteboards and documents too, not just code. It limits what
the tutor can edit, not what it can say: with `never`, it can still write a fix
in the chat. To stop that, say so in `TUTOR.md`.

An activity's `layout` also matters. In `chat`, the tutor can change nothing.
In `file_and_chat`, it can change only the one file shown.
