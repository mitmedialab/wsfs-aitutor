# The tutor

The tutor answers in the chat panel beside the student's workspace. A
question carries the chat so far, and says where the student is: their
files, and which are on their screen (`backend/llms/tutor/screen.py`). The
tutor reads what is in them with its tools, but for small documents, which go
with the question whole. The model answers in up to
twelve rounds of tool calls (`MOST_TOOL_ROUNDS` in `rounds.py`), then in
words. What an answer may use before it must finish is limited too ("What it
may spend").

Where it is, in `backend/llms/tutor/`, in the order a question goes through:

| File | What it does |
| --- | --- |
| `routes.py` | What the page calls: ask, listen, stop, a tool's result, the transcript |
| `transcript.py` | Writes a question down, and reads the transcript back |
| `conversation.py` | The conversation so far, as the model is given it |
| `briefing.py` | The prompt and the tools for this question, from the kits below and the course's settings |
| `screen.py`, `prefill.py` | What goes with the question before the tutor asks for anything |
| `workspace.py`, `document.py`, `board.py`, `mounts.py`, `scratch.py` | The kits: tools, and what the tutor is told about them |
| `generations.py` | Every answer being given, and the tool loop (`_converse`) |
| `rounds.py` | What the loop goes by: its limit, what it tells the model, how a call is carried out |
| `generation.py`, `recording.py` | One answer as it is given, and keeping it as it goes |
| `llm.py` | The models offered, and which provider each is asked through |
| `tutor.py` | The types they share, and what every tutor is told first (`SYSTEM`) |
| `shown.py`, `images.py` | Writing files, outputs and pictures out for a model |

## One tutor

There is one tutor. Code, a whiteboard, a deck or a reading: every question
is answered by the same tutor, briefed in the same order
(`backend/llms/tutor/briefing.py`):

1. what every tutor is (`SYSTEM` in `tutor.py`): neutral, with no subject
   and no way of teaching of its own;
2. where the student is working (`surroundings.py`): a web page with no command
   line, what a program can't do in the browser, that notes have a preview, and
   that some tools come and go with what is open. Every line was tried in the
   app's kernels. People read the same facts at `/app/platform/`
   (`frontend/src/routes/app/platform/platform.md`): change the two together;
3. its **kits** (`kit.py`), each a few paragraphs and the tools that go with
   them:
   - the documents' (`document.py`), when a structured document is on screen,
     and with a whiteboard among them, the graph's (`board.py`);
   - the workspace's (`workspace.py`): reading the files, and offering
     changes to them;
   - its own Python (`scratch.py`), when the tutor runs code;
   - the folders' (`mounts.py`): `/course`, `/activity`, `/activities`, and
     `/tutor` and `/memory` when it keeps notes;
4. what it may do to the student's work (`CHANGES`);
5. **how to teach**: the course's instructions, then the activity's (see
   below);
6. where the question is asked, when it is not somebody's work, and that
   staff are asking, when they are.

What is on screen decides only which kits a question gets. How the tutor
behaves (how it teaches, what it may change, whether it keeps notes or runs
code, which model answers) is set by the course and the activity, never by
the editor. A question with the same things open in the same activity gets
the same start every time, so a provider can serve it from its cache.

**What the cache is told to keep.** On Claude the tools and the system prompt
are kept for an hour, since everybody in the activity begins with them, and
the conversation and the question for five minutes: the conversation for the
person's next question, the question for its own next round
(`_mark_cacheable` in `llms/providers/anthropic.py`). A read costs a tenth of
the input price (a twentieth on Sonnet 5.6), so a first question costs over four times what the same
question costs once somebody else in the activity has asked one.

GPT-5.6 and later also cache only up to a breakpoint, and make one after the
question, where the next question no longer agrees. So three more are placed:
after the instructions, and after each of the last two questions
(`mark_reusable` in `llms/providers/openai.py`). That is from OpenAI's
documentation, not from a measurement. To see it work, with `OPENAI_API_KEY`
and `TUTOR_MODEL=gpt-5.6-terra`: ask one question each as two people in the
same activity within half an hour, then `./backend/cli/tutor-reading.sh --days
1`. The second person's question should have a cache read of several thousand
tokens; if the model's `cache read` stays at 0, the breakpoints are not read
back and every question is paying to write its whole prompt.

Gemini and Kimi cache on their own, when they can. Kimi is served by several
hosts behind OpenRouter, each with a cache of its own, so every request names
its conversation (`session_id`) and OpenRouter keeps it with one host. The name
is a keyed hash that only this server could tie to a person, and only until it
restarts (`name_conversation` in `generations.py`).

A tool call the model makes that it was not offered is refused, and never
reaches the browser (`_carry_out` in `generations.py`).

## How a course sets its tutor up

**How it teaches is prose, in files.** Staff write it in the course's files
and the activity's, in the app like any other file, and the settings list
which files, in order (`instructions` in `/course/settings.json`, and in
`/activity/settings.json`, whose list replaces the course's). With no list,
it is `/course/TUTOR.md` then `/activity/TUTOR.md`. The tutor is told each
file there is, in the order listed, and follows the later where they differ
(`teaching` in `llms/tutor/briefing.py`). A path that isn't there yet is
skipped, and the settings editor notes it. When nothing from `/course/` is
told, `DEFAULT_INSTRUCTIONS` comes first: hint first, point at what is off, do
not hand over the solution, be brief. Each file is cut at 20,000 characters
(`MOST_INSTRUCTIONS`), and the tutor is told so. The admin page previews
what the tutor is told, and how long it is (`POST
/admin/tutor/instructions/preview`), for the list in effect:
"Activity settings and files" and "Course settings and files" show it beside
the files, and ask again a couple of seconds after the files change.

Students may open both folders, so staff should write nothing in them they
would not have a student read.

Staff read the short version of this section at `/app/platform/tutor/`
(`frontend/src/routes/app/platform/tutor.md`), which the admin page links to
beside the preview. A setting added below belongs there too.

**It answers the course's own people.** Whoever is enrolled in the course, in
any role, and platform admins (`answers` in `routes/tutor_settings.py`).
Somebody a guest link let in from outside the course, a guest or a visitor
signed in as themselves, has no tutor. The workspace's load says so up front
(`tutor: false`, from `describe_tutor` in `routes/workspace/endpoints.py`), and
their page draws no tutor panel: no chat, no "Edits on" switch, no thinking
control. Their layout is the one without the tutor (`layout_for`): `chat`
is `full`, and `file_and_chat` is `file`, the one file alone, with the files
taking the tutor's room. A question sent anyway is answered `NOT_A_MEMBER`
("The tutor answers the people in this course, so it can't answer you
here."), as a canned answer, with no model asked: a link handed around
spends nothing of the course's keys. (Were one answered, the briefing would
still teach by the default: it reads `TUTOR.md` only as the asker could, and
a guest cannot open either folder.) An activity whose tutor is switched off
(`tutor.answers` false) is not this: its panel is still drawn, and each
question there is answered that the tutor is unavailable.

**What it may do is a handful of switches** (`TutorConfig`,
`backend/database/models/course.py`), set for a course under `tutor` in
`/course/settings.json` and for an activity under `tutor` in
`/activity/settings.json` (see [FILESYSTEMS.md](FILESYSTEMS.md#settingsjson)). An
activity's setting holds over its course's, and a course's over the default.
"Not set" falls through (`routes/tutor_settings.py`):

| Setting | Default | What it decides |
| --- | --- | --- |
| Changes to the student's work | offer, or apply when allowed | `never`: it is not offered the tools that change the work, and says what to change instead. `offer`: each change is a card. `offer_or_apply`: a card, or made at once if the student turned on "Edits on" |
| The tutor keeps notes | on | off: no `/tutor` or `/memory`, so no notes, no progress files and no `run_file`; the Files menu leaves them out |
| The tutor runs code | on | off: no `run_python`. It never runs the student's own code either way |
| Model | the server's | which model answers. A student cannot name another (`?model=` is refused, 403); staff and platform admins may, to try one, and so may anybody on a development server |
| Thinking levels offered | every level the model has | which levels the student's slider offers, of those the model has |
| Empty chat's title (`chat_title`) | "Ask the tutor" | what the chat says before the first question |
| Empty chat's description (`chat_description`) | "It can read your files in this activity." | the line under that title |
| Question box's hint (`chat_placeholder`) | "Ask a question…" | what the box a question is typed in says while it is empty |

`enabled` (whether the tutor answers at all) is the activity's
`tutor.answers`, stored as `tutor_enabled`.

The chat's three lines are words, not switches, and follow the same rule
one field at a time: an activity that sets only `chat_title` keeps the
course's description. Set to `""`, a line says nothing. The defaults read
right in every layout, the tutor alone with no file on screen included
(`CHAT_TITLE` and the rest in `database/models/course.py`).

**The layout limits what it may change.** An activity's `layout` says what
the student sees. In `file_and_chat`, one starter file beside the chat
(`layout_file`), the tutor is offered `propose_edit` for that file only, and
no `create_file`; a call for any other file is answered "not changed" by the
server, before the browser sees it (`workspace.only_edits`). In `chat`, the
chat alone, it is offered nothing that changes the work. A layout is about
a student's work only: asked in `/activity` or `/course`, the tutor is never
limited by one, and those files always open whole. The workspace's load
answers with what was resolved for whoever opened it (`tutor`, `model`,
`thinking_levels`, `tutor_changes`, `tutor_notes`, `chat_title`,
`chat_description`, `chat_placeholder`, `layout`, `layout_file`), and the
browser draws from that.

## What a question carries

A question says where the student is, and carries what is in their files
only when it is small or a decider guesses the answer will need it
(`describe_screen` in `backend/llms/tutor/screen.py`; the prefill, below). The browser sends it
as a `UserQuery` (`backend/llms/tutor/contract.py`): the question's text, the
snapshot it was asked at (`workspace_snapshot_id`), every file on screen
(`files_on_screen`: each panel of a split dock, each file once, as a
`ScreenFile` with its `EditorView`), the focused one (`focused_path`) and the
tabs behind (`background_tab_paths`). The question the model gets carries:
- the workspace's files, as of the snapshot the question was asked at: each
  one's path and size, and its first line when that says what it is, the
  way the tutor's folders are listed (at most 60; `list_files` lists the
  rest);
- every file on their screen, side by side included, the focused one first
  and marked "(focused)", each with a line:
  - its length in lines, or its type when it is not text ("a picture
    (image/png): read_file shows it to you");
  - for a starter file with a markdown file shown above it, that file's
    path: "(its metadata, shown above it: /activity/INSTRUCTIONS.md)"
    (`metadata_in_work` in `backend/routes/workspace/starter_files.py`);
  - what its editor shows of it: the lines in view, the cursor, a selection
    (`frontend/src/lib/workspace/editor-view.ts`);
  - for a file whose terminal shows runs, how many, and how the latest
    ended: "ran without error", or "raised" and its error line;
  - for a structured document, its format, its size and the first lines of
    its description (`document.brief`); for a whiteboard, how many items of
    each type are on it ("3 items: 2 ink (handwriting: only the picture shows
    it), 1 steps", `board.brief`);
- the files open in tabs behind those, by path;
- what changed in the files on screen since their last question: the lines
  gone and new, up to 2,000 characters, or how many when there are more; for a
  whiteboard, only that it changed (`backend/llms/tutor/changes.py`). An
  earlier turn carries no files, so without this a tutor shown a file the
  student has just put right told them it was still wrong;
- small documents, whiteboards among them, whole, exactly as `read_file`
  would answer, and the pictures of whiteboards with handwriting on them (see
  below);
- the text files on screen, the focused one first, while they fit in
  12,000 characters, exactly as `read_file` would answer;
- whatever else a decider, when the deployment has one, guessed the answer
  would need (the prefill, below);
- the listing of the tutor's other folders (`/course`, `/activity`, and
  `/tutor` and `/memory` when it keeps notes), as before (`mounts.listing`).
  When the tutor may write notes, its last line reminds it to
  (`mounts.NOTES_REMINDER`): without it, some models rarely did.

Everything else is fetched with a tool when the tutor needs it, and every
one of them answers as the student had it when they asked:

| What | Tool |
| --- | --- |
| a file's text, or an image file as the picture it is | `read_file` |
| what a run printed | `read_run_output` |
| a structured document on screen: its description in words and its JSON, or a whiteboard's list of items | `read_file` |
| the picture of a document's editor, taken when they asked | `read_file` with `picture: true` |

The pictures are still taken when the student asks. The browser draws
each document editor on screen and stores the PNG as one of the
workspace's loose blobs, named by its sha256. The question names it by that
hash (`EditorView.picture_sha256`). The documents' text (`model_text`) and
description go with the question too, and the server keeps them for
`read_file` (`ScreenContents` in `screen.py`): a large one reaches the model
only as the line above. So the student may go on working, or close the tab, while the tutor reads. A tool
result names a picture by its hash. The model is shown it only when the
workspace, or one of the tutor's folders, holds that blob (`pictures` in
`briefing.py`); so is a picture sent with the question. Runs are recorded
on their own; a file's `EditorView` names only the ids of the runs its
terminal shows (`execution_ids`). A question waits up to 15 seconds for the
server to have its snapshot and the saves that it names (`SAVES_WAIT_MS` in
`tutor-question.ts`). When the snapshot is refused, or isn't there by then, the
code files are left out of the question, and the documents, which carry what
they hold, still go.

**One place decides what goes up front:** `build_up_front_context` in
`screen.py`, by one rule (`select_up_front`):
- the documents on screen share one budget of 8,000 characters
  (`MOST_UP_FRONT`: about 3,000 tokens of JSON as Gemini counts it, 2,000
  of prose). The focused one is offered it first, then the rest in screen
  order: each that fits in what is left, as `read_file` answers with it,
  goes whole and takes that much of it;
- a whiteboard with handwriting on it (an item of kind `ink`) has its
  picture sent too, whatever its size: only the picture shows what was
  written, and a picture costs the same however much is drawn. At most two
  (`MOST_PICTURES_UP_FRONT`), the focused board's first;
- anything else is the line above, and every other picture waits for the
  tools.

Its line says what came with it ("It is below, as they had it, and the
picture of it is with this question"), and the document kit says not to read
again what a question carries. Why 8,000: reading costs a round,
and a round sends the whole prompt again. With gemini-3.8-flash, the round
that read a small board re-sent about 8,000 tokens, some 2,200 of them not
from the cache, for a few hundred tokens of items, and nearly every
question with a board or a document on screen read it. A larger one is cheaper
read on request: a 60-card deck (8,200 tokens) cost a question that read it
about the same in tokens not from the cache as sending it whole, and one
that did not need it half.

A large file costs the lines the tutor reads, and a large board or document
costs what the tutor reads of it. A question about code reads the file; one
about a large board usually reads the board; one about how a drawing
without handwriting looks asks for the picture. The chip above the
chat box (`FilesOnScreen.svelte`) shows which files the tutor will be told
are on screen. Under a question already asked, the same chip names the
files that were on screen with it (the one in focus ringed, with its runs)
and the tabs behind, and marks what went with it: a file's text, a picture,
a run's output (`Turn.sent` and `QueryReceipt.sent`, from the prefill's
reads, by entry and run). The rest are dimmed: named to the tutor, not
sent. A file that went opens to show exactly what the tutor was given, made
again at the question's snapshot (`GET .../chat/{message_id}/sent`,
`screen.read_sent_again`): a document's text comes with the picture taken as
they asked. A board's file is the drawing, and the list of its items the
tutor was given is not kept, so its picture stands in, and says so. Each read the tutor makes for itself while answering is a line in the
answer that opens the same way, to what its tool gave back
(`ToolPart.svelte`). A read of a file or a run is kept by reference, not
copied: the answer keeps the call, its first line and what it read by id,
and opening it makes it again (`GET .../chat/{message_id}/tools/{call}`,
`backend/llms/tutor/kept.py`). A document's JSON inside a result
(`read_file`, `view_document`, `edit_document`), and a long file the
tutor wrote inside its call (`write_file`), are kept as the version of the
file that has that text, found by comparing the two when the answer ends; a
text no version has is kept as it is. So what the tutor saw is always one
click away, and no file's text is stored twice. What is kept as it was said
is what nothing else has: a document as its editor put it in words, a
board's items, what the tutor's own Python printed, and the short lists
(`list_files`, `search_files`, `file_history`), which read other folders as
they were at that moment.

**The prefill** (`backend/llms/tutor/prefill.py`) makes the reads the tutor
would make, before it asks. A read costs a round, and a round sends the
whole prompt again. It has two parts, run at once:
- **the rule**, always applied, instant: `select_up_front` above, and the
  text files on screen, the focused one first, while they fit in
  `MOST_TEXT_UP_FRONT` (12,000 characters);
- **a decider**, when `TUTOR_PREFILL_MODEL` names one (`backend/llms/deciders.py`):
  a fast model asked, of everything else the tutor could read (`candidates`:
  a board's or a document's picture, a board or document too large for the
  rule, a file too large, a tab behind, the instructions shown above a
  starter file, what a run printed, the smallest files not open), whether
  the answer will need it. One yes/no question each, answered with a
  probability. It is shown the question, the last four lines before it,
  the lines about the files on screen (not the workspace's listing) and what
  each read is: never a file's text. What it
  says yes to (at `THRESHOLD`, 0.35: low, since a read left out costs a
  round and one sent for nothing only its tokens) goes too, most probable
  first, within 16,000 characters and three pictures in all.

The rule's reads are made while the decider thinks. A decider that has not
answered within the deadline (1 s), or fails, is dropped, and the question
goes with the rule's reads, as it would with no decider. Every read is made
with the tool the tutor would have called, so who may read what is checked
as it always is, and the file's line says it is below. The tools stay
offered: a guess that left something out costs the round it would have
cost anyway.

| `TUTOR_PREFILL_MODEL` | decider |
| --- | --- |
| unset | `decisions:cloudflare/clef-flash` (`deciders.DEFAULT`) when `OPENROUTER_API_KEY` is set; otherwise none |
| empty, or `off` | none: the rule alone |
| `jev` | TypeSafe's Jev decision model (pinned, `deciders.JEV`): from TypeSafe with `TYPESAFE_API_KEY` (untested), else through OpenRouter's Decisions API with `OPENROUTER_API_KEY` |
| `jev:<model>` | a Jev by TypeSafe's name (`jev-latest`), from TypeSafe (untested) |
| `decisions:<model>` | any model OpenRouter's Decisions API serves (`decisions:cloudflare/clef-flash`) |
| a chat model's id | that model, asked for the probabilities as JSON, thinking off (`claude-haiku-5-5`, `gemini-3.5-flash-lite`). For comparing: on 2026-12-22 the two tried took about a second and said no to everything |
| several, with commas | all at once; each read takes the highest probability any gave. For comparing them |

THE DEFAULT IS OPENROUTER'S. On the labeled cases (`evals/prefill_cases.yaml`,
three times each, 2026-12-22), Clef Flash through OpenRouter got every read
right (48 of 48) at a median of 262 ms and $0.000015 a question; Jev through
OpenRouter had 92% recall and precision and a median of 137 ms. Each request
asks OpenRouter for providers that neither keep nor train on what they are
sent (`deciders.OPENROUTER_DATA_POLICY`); the Decisions API accepts it, and
does not say whether it routed by it.

`TUTOR_PREFILL_DEADLINE_MS` and `TUTOR_PREFILL_THRESHOLD` change the other
two. Each answer keeps what its prefill did (`ChatPrefill`, the table
`wsfs_chat_prefills`): the decider, what became of it, how long it took and
the rule's budget; and a row per read that went or that a decider was asked
about (`ChatPrefillRead`, `wsfs_chat_prefill_reads`), with its probability.
Reads are kept by entry and run, never by path and never what they gave: the
question's snapshot says the version of every file the person had, so the
text that went is read back from there. A snapshot is one row -- who, when,
and the workspace's position in its stream of changes, from which the logs
give back the whole tree -- and a row for each file that was on screen
otherwise than the server held it, such as typing not yet sent
(`WorkspaceSnapshot`, `backend/wsfs/models.py`). What was in front of the person is
the question's own rows (`ChatAttachment`): each file on screen with its
editor, which was focused and, for a board or a document, the picture taken
as they asked; and the tabs behind. Each tool call in the answer's `parts`
keeps the round it was made in (`round`, from 0). Two ways to compare
deciders:
- `EVAL_DECIDERS="jev;claude-haiku-5-5" ./backend/cli/test.sh
  llms/tutor/evals/__tests__/prefill_cases.py`: each decider on hand-labeled
  questions (`evals/prefill_cases.yaml`), for recall, precision and time,
  without the tutor;
- `EVAL_PREFILL="before;rule;jev"` with the live evaluation
  (`evals/__tests__/live.py`): the whole tutor, once per prefill, for rounds,
  reads and tokens per turn. `before` is as it was before the prefill.

The keys go in `backend/.test.env`, which git ignores.

**How the tutor reads** (`backend/llms/tutor/evals/reading.py`) is the
report that says whether the prefill pays, from what answers keep: for each
answer, the focused file's kind, how many files were on screen and tabs
behind, what went up front, every read the tutor made itself
(`read_file`, `read_run_output`,
`search_files`, `list_files`, `file_history`) and the round it made it in,
and what it cost in tokens, dollars and time. Each read is told apart by what it was of (the
focused file, another on screen, a tab behind, the instructions above a
starter file, a file not open, a picture, a run's output, the tutor's own
folders, a search or listing) and by whether the prefill could have made
it: it went up front already (a re-read), the rule at today's budget would
send it, a decider was asked and said no (a miss), a decider could have
been asked (a candidate), or neither. Run it on the host whose backend is
running, production included:

```bash
./backend/cli/tutor-reading.sh             # the last 7 days
./backend/cli/tutor-reading.sh --days 30   # --since/--until (ISO 8601), --all
./backend/cli/tutor-reading.sh --each      # a line per answer too
./backend/cli/tutor-reading.sh --json      # the counts as JSON
```

**What an answer cost** is kept in tokens, as the provider counted them over
every round, a round that failed included (`ChatUsage`): input at full price,
output, cache reads, cache writes, and of those how much of the output was
thinking and how much of the writing was for an hour. The report turns them
into dollars at the prices in `backend/llms/prices.py`, each with its source and
the day it was read. That is an estimate, not the bill, and an answer whose
model has no price there is left out of the total, which says how many were.

It reads only, twice over: its connection makes every transaction read only
(`default_transaction_read_only`), and the report runs in one `READ ONLY`
transaction, rolled back. It prints counts and categories, never a
question, an answer, a file's text, a user or a path (`--each` numbers the
answers and names none). What it cannot show: whether a read sent up front
and not read again was needed (only that the tutor read nothing more); the
rounds of an answer kept before parts kept their round, which only the words
between calls tell apart (shown as "at least"); and where a read was for an
answer whose prefill kept no screen ("where unknown"). `read_run_output`
with no path is counted as the focused file's runs, or the only file
showing runs. The live evaluation writes the same report as `reading.md`
beside its own. Scripted tutors follow their scripts, so the scripted
scenarios (`evals/__tests__/reading.py`) prove the counting, not how a real
model reads.

**Which file a tool means.** More than one document can be on screen, side by
side. `view_document` and `edit_document` take the path of the one they mean
as `file_path`; with none, they mean the only document on screen, else the
focused one, and otherwise the call fails and names the ones it could mean
(`resolveFilePath` in `frontend/src/lib/tutor/screen-files.ts`). The browser
finds the file among the editors open by that path, not the panel in focus, so
a change card applies to the file the call named.

## Tutor tools

Every question is offered the workspace's reads below, and the tools of the
other kits it gets (see [One tutor](#one-tutor)). One asked with a structured
document on screen (a deck, a beat, a notebook, a molecule, a reading, a
whiteboard) also gets `view_document` (as it is now, with a fresh picture) and
`edit_document` (`document.py`, `frontend/src/lib/documents/README.md`), and is
told how to read each format there; with a whiteboard, `show_graph` too
(`board.py`). The tools that change the student's work (`propose_edit`,
`create_file`, `edit_document`) are left out when the activity says `never`.
The note tools are left out when notes are off, `run_python` when the tutor
does not run code, and `run_file` (which runs a file of its own notes) when
either is off.

**A whiteboard is a document.** The tutor reads and changes one with the same
tools as a deck of cards. Two things set it apart. Its file holds the drawing
tool's own records, which say nothing to a reader, so what the tutor reads is
the list of its items that its editor makes (`summarize` in
`frontend/src/lib/editors/whiteboard/operations.ts`), and an edit to that list
is made on the board (`board-edits.ts`). And its items are named by id
(`items[shape:a1].latex`), not by number, because they are listed by where they
are. An item reads the way it is written: what the tutor sees of one is what it
can say to add one.

| Tool | Runs | What it sees or does |
| --- | --- | --- |
| `list_files(path?)` | server | every file in the workspace and its folders, with its size; or one folder's, such as another activity's (`/activities/lab-2/work`) |
| `read_file(path, start_line?, end_line?, version?, picture?)` | server | a text file's lines, numbered; at most 400 lines a call, and it says where to read on. An image file (PNG, JPEG, GIF, WebP) comes back as the picture. With `version`, the file as it was at that version. A document on screen comes as they had it, in words and as JSON, and with `picture` as they saw it; asked for lines or a version, it is a text file |
| `view_document(file_path?)` | browser | a document on screen as it is now, with a fresh picture |
| `edit_document(edits, file_path?, why?)` | browser | a card with changes to a document on screen, by JSON path, and Apply and Dismiss buttons; made at once if the student allows |
| `show_graph(expressions, viewport?, title?)` | server | a live Desmos graph in the chat, which the student can put on their board |
| `file_history(path, before_version?)` | server | a file's versions, newest first and numbered from 1 for the oldest: when, by whom, and its size; the newest 20, and `before_version` pages back |
| `search_files(pattern, regex?, ignore_case?, path_glob?)` | server | matching lines in every text file, as `path:line: text`; at most 50 |
| `read_run_output(path?, runs?)` | server | what the latest runs printed (at most 5), whether they raised, and whether the file has changed since |
| `show_lines(path, start_line, end_line)` | browser | opens the file and highlights the lines on the student's screen |
| `propose_edit(path, find, replace, why)` | browser | a card with the change and Apply and Dismiss buttons; made at once if the student allows |
| `create_file(path, content, why)` | browser | a card with the new file and Create and Dismiss buttons; made at once if the student allows |
| `write_file(path, content)` | server | writes a file in `/tutor` or `/memory` |
| `edit_file(path, old_text, new_text)` | server | changes text that is in a `/tutor` or `/memory` file exactly once |
| `delete_file(path)` | server | deletes a file or folder from `/tutor` or `/memory` |
| `run_file(path)` | browser | runs a Python file from `/tutor` in a kernel of its own, with every folder at its own path; what it writes in `/tutor` and `/memory` is kept |
| `run_python(code, caption)` | browser | runs a scratch snippet of the tutor's own in the student's browser, to check something or draw a figure |

The reads are in `backend/llms/tutor/workspace.py`. The browser tools are in
`frontend/src/lib/tutor/code.svelte.ts`. The card is
`ProposedChange.svelte`, and the workspace does the changing
(`codeHands`, in `frontend/src/lib/workspace/handles.ts`). A document's
changes are offered on a card too (`ProposedAction.svelte`, `editDocument` in
`tools.ts`).

**A card is only ever about the student's own files.** `propose_edit` or
`create_file` with a path in one of the folders, such as `/tutor/check.py`, is
answered by the server (`FolderWriter.prepare_change`): the tutor is told to
write its own files itself, and that `/course` and `/activity` are not the
student's to change.

**The server reads what the student had when they asked.** A question carries
a snapshot of the workspace. The reads see the files at that snapshot,
including the asker's own unsaved drafts and never anyone else's. A question
without a snapshot, or with one taken by someone else, is read as the
workspace is now, and every answer says so. Each call first checks that the
asker may still read the workspace, by the rule the routes use
(`authorize_workspace_access`). Files over 1 MB are neither read nor searched,
and the tools say so.

**The student stays in charge of their files.** By default no tool changes
one. `propose_edit`, `create_file` and `edit_document` answer "proposed" at
once, and the change happens only when the
student presses Apply or Create. Where the activity allows it
(`offer_or_apply`, the default), a student can switch on "let the tutor
change my files without asking" in the chat's heading. The switch is kept in
their browser (`consent.svelte.ts`), and is not drawn where the activity says
`offer`. With it on, the same calls make the change at once and answer
"applied". The card says it was made without asking. The tutor is told not to
build on an offered change before it is applied (`CHANGES` in
`briefing.py`). What the student pressed, Apply or Dismiss, is kept against
the question (`wsfs_chat_choices`, `POST /wsfs/workspaces/{id}/chat/choices`)
and comes back with the transcript (`Turn.choices`), so after a reload each
card is drawn as it was left. A card pressed while its answer is still
arriving is kept too, and applied stays applied. The model is not told; it
sees an applied change in the files. An applied edit is one
step in the editor's undo history, so one Ctrl-Z takes it back. `find` must be
in the file exactly once, character for character; otherwise the tool refuses
and tells the model why. Apply checks again, so lines the student has changed
since are left alone. The model is told to look before it guesses, to point at
lines rather than paste them, to offer an edit only when asked or stuck, and
never to rewrite a whole file or solution (`SYSTEM` and `CHANGES_SYSTEM` in
`workspace.py`).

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
progress changed. When it replies first and writes its notes after, it is
asked to say only `DONE` if it has replied, and that word is not passed on:
some models otherwise say the whole reply again (`CLOSE_AFTER_NOTES` in
`rounds.py`). When it writes its notes and the student has been shown no words
yet, it is told so (`NOTHING_SAID_YET`): Claude's newer models hide most of what
they write before a tool call, and then go on as if the student had read it. It runs its Python files with every folder at its own path
(code mode). The student can read all of it. See
[FILESYSTEMS.md](FILESYSTEMS.md).

**Preparers and finishers.** A browser tool may have a server step on each
side (`Preparer` in `rounds.py`). A preparer fills in the call before it
goes to the browser, and may return a `finish` that sees the browser's
result before the model does. `run_file` uses both:
- `FolderWriter.prepare_run` sends the folders' files;
- `finish_run` keeps what the run wrote in `/tutor` and `/memory`.

A finish that fails still lets the model hear what the browser said, with
the reason added.

**A tool that fails** on the server is told to the model as a failure, and the
answer goes on without it (`run_server_tool` in `rounds.py`).

## A question sent again

The browser names a question before it sends it (`message_id`), and sends it
again when no receipt came back. The same name again gets the answer it has:
the one being given, or the one written down, never a second (`Place` in
`generations.py`, `routes.ask`). A question is put to the tutor again only when its
answer never began, or was lost before it could be written.

## How an answer ends

It is finished, or it is one of these three, and what the tutor had said by
then is kept with what it cost (`ChatAnswer`), shown in the transcript, and
replayed with the next question:

| Kept as | When | The panel says |
| --- | --- | --- |
| `failure`: why | the provider or the tutor's own code raised | in red, that it stopped before finishing, and to ask again. Why is in the row, and in the log |
| `cut_short`: `stopped` | the student pressed Stop | "You stopped the tutor here." |
| `cut_short`: `interrupted` | the server went away while it was being given | that it was cut off, with a button to ask again |

**A server that dies loses about a second of an answer** (`recording.py`).
What is new in it is kept every second while it is being given
(`wsfs_chat_said_so_far`), and the commit that writes the answer takes that out
again. A server that starts writes down whatever it finds there as an
interrupted answer, before it takes a request. Each second costs one small
insert; the table is empty when nobody is being answered. The tutor is not
asked to go on by itself: "Ask again" puts the same words to it as a new
question, because the old one has its answer.
An answer that ends while the database is restarting is written once it is
back, if that takes less than two minutes (`AGAIN_AFTER`).

**A page whose connection is lost looks for its answer**: it reads the
transcript until the server is back, up to a minute, and then hears the rest of
the answer or shows how it ended. The stream says every five seconds that it is
there, so that one that says nothing for fifteen is known to be gone.

**Stop** (`POST /chat/{message_id}/stop`, the asker's own answers only) ends
the answer on the server: it closes the provider's stream, so that no more is
written, and asks for no further round. A tool the browser
had not finished is answered "Not done", since a call must have a result to be
replayed. Every page listening hears the end. Leaving the page is not Stop: the
answer is finished and kept, and a page opened meanwhile hears it from its
beginning (`Turn.token`).

What a stopped answer used is what its provider had said by then. Claude and
Gemini say it as they go, Claude the output only in part; OpenAI and OpenRouter
say it at the end, so for them the round that was stopped is not counted.

## Adding a tool

A tool belongs to a kit (`kit.py`): the paragraphs that say what it is for,
and the tools. Add it to the kit it belongs with, or make a kit and add it to
`brief_tutor` in `briefing.py`. A tool that changes the student's work goes
in the kit's `CHANGE_TOOLS`, so `never` leaves it out. Say what the tool
does, not how to teach with it: that is the course's to say.

A server tool is a function from the call's input to `{"ok": ..., "text":
...}`, or a coroutine returning that; `briefing.py` binds it to the question.
A browser tool is listed in a module's `TOOLS` but has no server function: the
call goes to the browser in the answer stream, `lib/tutor/tools.ts` carries it
out, and `POST /chat/tools` returns the result. Nothing else is needed for
later questions: every answer's calls are recorded, and replayed to the model
with what each returned.

## What a later question carries

Earlier answers go back to the model as they happened: the words, then each
call, then its result (`_replay_answer` in `conversation.py`). Results are cut to 1,500
characters and pictures are left out. The ids are made fresh, because each
provider's own ids need not be valid for another.

Words alone are not enough. Kimi, shown its own earlier "Done -- retries is
now 5" with no call before it, said "Done" to every later edit and made
none. With the calls replayed it made them. GPT and Gemini made them either
way.

## What it may spend

A question costs about a cent, and nothing else in the app keeps a script from
asking for hours. So there are limits (`backend/llms/tutor/limits.py`), each an
environment variable; unset is the default, and `0` is no limit.

| Variable | Default | What it limits |
| --- | --- | --- |
| `TUTOR_MOST_TOKENS_PER_ANSWER` | 300,000 | The tokens one answer may use over all its rounds, those from the cache included. When another round would take it over, the tutor is told to finish in words with what it has, as after the twelfth round. |
| `TUTOR_MOST_ANSWERS_AT_ONCE` | 2 | One person's questions being answered at a time, in all their workspaces. |
| `TUTOR_MOST_QUESTIONS_PER_HOUR` | 60 | One person's questions in any sixty minutes. |
| `TUTOR_MOST_DOLLARS_PER_PERSON_PER_DAY` | 5 | What one person's answers may cost in any 24 hours: about three hundred questions. |
| `TUTOR_MOST_DOLLARS_PER_DAY` | none | The same for everybody together. Only the deployment knows how many people it has, so this one is off until it is set. |

A question over one of the last four is refused before anything is written
(`429`): the panel says why and when to ask again, and what was typed is back in
the box. The people who teach are held to them too.

The dollars are counted from the tokens each answer used and the prices in
`backend/llms/prices.py`, which are dated and can go stale:
`./backend/cli/check-prices.sh` compares them with two public lists, and writes
the line for a model that has none (`check-prices.sh <model>`). For a model
through OpenRouter they are its maker's price, and the host that answers mostly
charges less. An answer still being written is not in the count yet, nor is what
chose the reads that went with a question (a small fraction of a cent each).

**Set a spend limit at the provider as well**, in its console. These count what
the app asks for; only the provider counts what is billed.

How an answer is made to finish: the model is told so in words after its last
tool results (`FINISH_IN_WORDS` in `rounds.py`). On every provider but Claude it
is also not allowed another call. On Claude that would cost the cache of the
whole conversation, so there it is only told, and is made to if it calls a
tool anyway.

An answer that ends without a word is asked for its words once more
(`NOTHING_SAID_YET`). If it still has none it counts as failed, so the student is
told to ask again rather than shown a blank.

## Thinking levels

Each model's levels are in `OFFERS` (`llm.py`); the panel starts at the
least one offered. Kimi offers no `off`: with reasoning off it stops using
its tools, and answers "can you fix it?" with "I can't directly modify
files". Gemini, Claude Sonnet 5.6 and GPT-6.2 Sol offer no `off` because they
always think, or decide for themselves.

A course that wants one level for everybody names just that one (`"thinking":
["medium"]` under `tutor` in its settings), and the panel then draws no choice.

Tests: `backend/llms/tutor/__tests__/briefing.py` (the one tutor: settings,
kits by what is on screen and by the switches, a board beside a deck, the
course's and the activity's instructions, staff and guests), `screen.py`
(what a question carries, the rule for small documents and the shared budget,
boards' handwriting, and `read_file` of a document, a board and an image),
`documents.py`,
`backend/routes/__tests__/tutor_settings.py`
(the routes: the load, `?model=`, the admin settings, who is answered and
the layout without the tutor, what the chat says),
`backend/llms/tutor/__tests__/workspace_tools.py` (the reads),
`folders.py` (the tutor's own folders), `tool_rounds.py` (the loop, against
every provider's fake, and a browser call the server prepares), `replayed.py`
(earlier answers, and how each provider is given them), `offers.py`, the
tests at the bottom of `code.svelte.ts`, `ProposedChange.svelte` and
`board-edits.ts`, and,
with a real model, `e2e/browser/tutor-code.mjs`, `tutor-documents.mjs`,
`tutor-board.mjs` and `tutor-config.mjs` (`MODEL=<id>` picks the model).
