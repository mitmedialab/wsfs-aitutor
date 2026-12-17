# The tutor

The tutor answers in the chat panel beside the student's workspace. A
question carries the chat so far, and names the files on the student's
screen (`backend/llms/tutor/routes.py`). The model answers in up to twelve
rounds of tool calls (`MOST_TOOL_ROUNDS` in `tutor.py`), then in words.

## What a question carries

The files on screen are named, not sent (`_shown` in `tutor.py`). Each one
gets a line:
- its path, as the student sees it;
- its length in lines, or its type when it is not text;
- what its editor shows of it: the lines in view, the cursor, a selection
  (`frontend/src/lib/workspace/editor-view.ts`);
- for each file whose terminal shows runs, how many, and how the latest
  ended: "ran without error", or "raised" and its error line.

The tutor reads what it needs with `read_file` and `read_run_output`, which
read the files as they were when the question was asked. A 400-line file
costs the lines the tutor reads, not 400, and nothing it does not need is
sent. Images on screen still go along as images, since a read cannot show
a picture. An open whiteboard or structured document still goes along whole
(its description, its text, a picture), because that is how its tools are
offered. The chip above the chat box (`AttachedFiles.svelte`) shows which
files the tutor will be told are on screen.

## Tutor tools

Every question is offered the workspace tools below. A question asked with
the whiteboard open also gets the board's tools (`board_tutor.py`), and one
asked in a structured document (a deck, a beat, a notebook, a molecule, a
reading) gets `view_document` and `edit_document` (`document_tutor.py`,
`frontend/src/lib/documents/README.md`). Each kind of question gets the same
list every time, so a provider can serve the start of the prompt from its
cache.

| Tool | Runs | What it sees or does |
| --- | --- | --- |
| `list_files(path?)` | server | every file in the workspace and its folders, with its size; or one folder's, such as another activity's (`/activities/lab-2/work`) |
| `read_file(path, start_line?, end_line?, version?)` | server | a text file's lines, numbered; at most 400 lines a call, and it says where to read on. With `version`, the file as it was at that version |
| `file_history(path, before_version?)` | server | a file's versions, newest first and numbered from 1 for the oldest: when, by whom, and its size; the newest 20, and `before_version` pages back |
| `search_files(pattern, regex?, ignore_case?, path_glob?)` | server | matching lines in every text file, as `path:line: text`; at most 50 |
| `read_run_output(path?, runs?)` | server | what the latest runs printed (at most 5), whether they raised, and whether the file has changed since |
| `show_lines(path, start_line, end_line)` | browser | opens the file and highlights the lines on the student's screen |
| `propose_edit(path, find, replace, why)` | browser | a card with the change and Apply and Dismiss buttons; made at once if the student allows |
| `create_file(path, content, why)` | browser | a card with the new file and Create and Dismiss buttons; made at once if the student allows |
| `write_file(path, content)` | server | writes a file in `/tutor` or `/memory` |
| `edit_file(path, old_text, new_text)` | server | changes text that is in a `/tutor` or `/memory` file exactly once |
| `delete_file(path)` | server | deletes a file or folder from `/tutor` or `/memory` |
| `run_file(path)` | browser | runs a Python file from `/tutor` or `/memory` in a kernel of its own, with every folder at its own path; what it writes in `/tutor` and `/memory` is kept |

The reads are in `backend/llms/tutor/code_tutor.py`. The browser tools are in
`frontend/src/lib/tutor/code.svelte.ts`. The card is
`ProposedChange.svelte`, and the workspace does the changing
(`codeHands`, in `frontend/src/lib/workspace/handles.ts`). The document's
and the board's changes are offered on a card too (`ProposedAction.svelte`,
`change` in `tools.ts`).

**The server reads what the student had when they asked.** A question carries
a snapshot of the workspace. The reads see the files at that snapshot,
including the asker's own unsaved drafts and never anyone else's. A question
without a snapshot, or with one taken by someone else, is read as the
workspace is now, and every answer says so. Each call first checks that the
asker may still read the workspace, by the rule the routes use
(`authorize_workspace_access`). Files over 1 MB are not read; the tool says to
search them instead.

**The student stays in charge of their files.** By default no tool changes
one. `propose_edit` and `create_file`, `edit_document` and the board's
changes answer "proposed" at once, and the change happens only when the
student presses Apply or Create. A student can switch on "let the tutor
change my files without asking" in the chat's heading. The switch is kept in
their browser (`consent.svelte.ts`). With it on, the same calls make the
change at once and answer "applied". The card says it was made without
asking, and the board and document prompts tell the model not to build on an
offered change before it is applied (`CHANGES_ASKED`). An applied edit is one
step in the editor's undo history, so one Ctrl-Z takes it back. `find` must be
in the file exactly once, character for character; otherwise the tool refuses
and tells the model why. Apply checks again, so lines the student has changed
since are left alone. The model is told to look before it guesses, to point at
lines rather than paste them, to offer an edit only when asked or stuck, and
never to rewrite a whole file or solution (`WORKSPACE_SYSTEM`).

**Read-only.** A read-only workspace (`readonly_filesystem`), a file an add-on
keeps read-only, or an activity whose side panel owns the files: the browser
tools refuse to propose there, and Apply refuses too. The server also
refuses every write to a workspace the person may only read
([FILESYSTEMS.md](FILESYSTEMS.md)). A file an add-on keeps read-only, and a
side panel's files, are enforced in the browser only, as they are for the
student's own typing.

**The tutor's own folders.** Beside the workspace, a question may have:
- `/course` and `/activity`: the course's and the activity's files from
  staff;
- `/tutor` and `/memory`: the tutor's own files and notes about the
  **learner**, with its **progress files**. The learner is the person asking,
  except when course staff ask in a student's work: then these are the
  student's, read only, and the tutor is told it is answering staff
  (`filesystems.learner`, [FILESYSTEMS.md](FILESYSTEMS.md#the-tutors-folders));
- `/activities/<slug>/…`: the learner's other activities, opened only when
  asked for.

The reads read them by their whole path. The tutor writes only `/tutor` and
`/memory`. It keeps the student's progress in `/tutor/progress.md` and
`/memory/progress.md`, edited in place, so `file_history` shows how the
progress changed. It runs its Python files with every folder at its own path
(code mode). The student can read all of it. See
[FILESYSTEMS.md](FILESYSTEMS.md).

**Preparers and finishers.** A browser tool may have a server step on each
side (`preparers` in `tutor.py`). A preparer fills in the call before it
goes to the browser, and may return a `finish` that sees the browser's
result before the model does. `run_file` uses both:
- `FolderWriter.prepare_run` sends the folders' files;
- `finish_run` keeps what the run wrote in `/tutor` and `/memory`.

A finish that fails still lets the model hear what the browser said, with
the reason added.

**A tool that fails** on the server is told to the model as a failure, and the
answer goes on without it (`_carried_out` in `tutor.py`).

## Adding a tool

A server tool is a function from the call's input to `{"ok": ..., "text":
...}`, or a coroutine returning that; `routes.py` binds it to the question.
A browser tool is listed in a module's `TOOLS` but has no server function: the
call goes to the browser in the answer stream, `lib/tutor/tools.ts` carries it
out, and `POST /chat/tools` returns the result. Nothing else is needed for
later questions: every answer's calls are recorded, and replayed to the model
with what each returned.

## What a later question carries

Earlier answers go back to the model as they happened: the words, then each
call, then its result (`_replayed` in `tutor.py`). Results are cut to 1,500
characters and pictures are left out. The ids are made fresh, because each
provider's own ids need not be valid for another.

Words alone are not enough. Kimi, shown its own earlier "Done -- retries is
now 5" with no call before it, said "Done" to every later edit and made
none. With the calls replayed it made them. GPT and Gemini made them either
way.

## Thinking levels

Each model's levels are in `OFFERED` (`llm.py`); the panel starts at the
least one offered. Kimi offers no `off`: with reasoning off it stops using
its tools, and answers "can you fix it?" with "I can't directly modify
files". Gemini offers no `off` because its API has none.

Tests: `backend/llms/tutor/__tests__/workspace_tools.py` (the reads),
`folders.py` (the tutor's own folders), `tool_rounds.py` (the loop, against
every provider's fake, and a browser call the server prepares), `replayed.py`
(earlier answers, and how each provider is given them), `offers.py`, the
tests at the bottom of `code.svelte.ts` and `ProposedChange.svelte`, and,
with a real model, `e2e/browser/tutor-code.mjs` and `tutor-documents.mjs`
(`MODEL=<id>` picks the model).
