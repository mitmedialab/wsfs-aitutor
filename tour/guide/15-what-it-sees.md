# What the tutor sees, and how anyone can check
<!-- nav: What the tutor sees -->

```video
name: student-opens-what-it-saw
poster: 32
caption: Under the question, the student opens what went with it: main.py's text, and what its run printed. Then they open the one read the tutor made for itself.
```

Try it with `tour/demo.sh state student`: open `main.py`, press Run, ask *Why does my program crash?*, then click `main.py` under your question.

Two things pull against each other here. A tutor that must look everything up is slow: each lookup is a **round**, and a round sends the whole prompt again. A tutor that is handed everything is slow and expensive too. So a question carries a short description of where the student is, what they have changed since they last asked, and the few reads its answer will almost surely need. The tools fetch the rest.

## The prefill: a read made before it's asked for

```snippet
file: backend/llms/tutor/prefill.py
from: A READ THE TUTOR WOULD MAKE, MADE BEFORE IT ASKS
to: `MOST_PREFILLED` characters and `MOST_PICTURES` pictures.
```

In the video, `main.py` went by **the rule**: it was on screen, and small. What its run printed went because **the decider** guessed the question needed it. Neither was sent `stats.py`, so the tutor read it, which is one round. Nothing is lost by a wrong guess but that round.

The rule for documents is one function with nothing to configure:

```snippet
file: backend/llms/tutor/screen.py
from: def select_up_front(contents: ScreenContents) -> UpFrontSelection:
to: return UpFrontSelection(
mark: MOST_UP_FRONT
```

## The decider: a fast model with a deadline

A decider answers one yes-or-no question per file, with a probability. It is told the question, the last few lines of the conversation, and what the tutor is told of the screen: each file's path, kind and size, which lines are in view, and the last line a failed run printed. It is never sent a file's text, though a document's first two lines can be the student's own words. [THIRD_PARTY.md](THIRD_PARTY.md) has the whole list, for whoever has to approve it. It has one second. If it's late, or fails, the question goes with the rule's reads alone:

```snippet
file: backend/llms/tutor/prefill.py
from: async def decide(
to: return "decided", replace(judgment, probabilities=by_read), None
mark: asyncio.wait_for(
mark: return "late"
```

`TUTOR_PREFILL_MODEL` picks it; [TUTOR.md](TUTOR.md#what-a-question-carries) has the table of what it may name. A deployment with an OpenRouter key gets Cloudflare's Clef Flash. On the project's 16 labeled cases, three times each, it made the right choice all 48 times, at about a quarter of a second and $0.000016 a question. Those cases are small and written by us, so they show it isn't obviously wrong, not that it's always right. Jev, TypeSafe's decision model, can be chosen too. It has been run through OpenRouter, but **straight from TypeSafe it is untested**.

This tour has no key, so its stand-in plays the decider as well, from the `decider` rows of its script:

```snippet
file: tour/stand-in-model/server.py
from: def judge(text: str) -> str:
to: for key, read in
```

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/llms/tutor/__tests__/prefill.py
DEV_ID=tour ./backend/cli/quicktest.sh backend/llms/tutor/__tests__/screen.py
DEV_ID=tour node e2e/browser/tutor-prefill.mjs    # in the app: what went, as the rows and the panel say
```

## What changed since the last question

A question shows the files as they are now. Earlier questions in the conversation carry no files, only what was said. So a student who fixed their code as they were told, then asked *is that it?*, showed the tutor a right answer beside its own memory of a wrong one. In a simulated class, it told such students that their fix hadn't saved.

Now each question also says which lines on screen have changed since the last one. The snapshot of the last question, below, is what they are compared with:

```snippet
file: backend/llms/tutor/changes.py
from: MOST_CHANGED = 2_000
lines: 14
```

```snippet
file: backend/llms/tutor/changes.py
from: async def describe_changes(
to: return "\n".join([_HEAD, *lines]) if lines else ""
mark: before.content_version == file.content_version
mark: kind != "board"
```

A whiteboard's file is the drawing library's own records, so for a board it says only that it changed.

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/llms/tutor/__tests__/changes.py
```

## Showing it

Every file and every read the tutor is given can be opened, by the person who asked:

- **Under the question**, each file says how it went: as text, as a picture, or by what its run printed. One that was only named is dimmed.
- **In the answer**, each read the tutor made is a line that opens to what came back.

Both are drawn from the record, not from memory: opening one makes the read **again**, against the same versions. So it works the same a month later.

```snippet
file: backend/llms/tutor/routes.py
from: @router.get("/workspaces/{workspace_id}/chat/{message_id}/tools/{call}")
to: is answered as no such question."""
```

## A snapshot is one row

"The same versions" is what the snapshot is for. The workspace's logs already keep every version of every file, in order. So a snapshot doesn't list files. It writes down **how far along the log** the student was, plus a row for each file their screen had otherwise, such as typing not yet sent:

```snippet
file: backend/wsfs/models.py
from: class WorkspaceSnapshot(WithMintedID
to: is the place of the newest change it could have seen.
```

```snippet
file: backend/wsfs/models.py
from: class SnapshotDifference(
to: it: a file made elsewhere that had not arrived yet.
```

Usually there are no differences, so a question asked in a workspace of a thousand files costs one row.

A row may name a save that the server hasn't received yet: a snapshot is queued the moment it is taken, and can overtake the save. It is kept as it names things, and reads back as that save once it lands. Until then the tutor is told that the file's text hasn't reached the server, and is shown no other version in its place. To have it there, a question waits up to 15 seconds for its saves ([SYNCING.md](SYNCING.md#a-snapshot)).

## Nothing is stored twice

An answer is kept with every tool call it made. What those calls returned is mostly files, and the files are already kept. So the answer keeps a way back instead of a copy:

```snippet
file: backend/llms/tutor/kept.py
from: NOTHING IS KEPT TWICE.
to: way by the time somebody reads this.
```

A document's text, or a long note the tutor wrote, is matched to a version **by comparing the characters**. If no version has exactly that text, the text itself is kept. That's the rule to hold on to if you add a tool: keep a reference only when it gives back exactly what the tutor saw.

```snippet
file: backend/llms/tutor/kept.py
from: async def keep(
to: return kept
mark: _is_by_reference(result)
mark: _find(find_saved, result, text)
```

If your tool shows a file's text, put the file's `entry` in the result's `data`. `keep` finds the version.

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/llms/tutor/__tests__/kept.py
DEV_ID=tour ./backend/cli/quicktest.sh backend/llms/tutor/__tests__/sent.py
```

## Did it help?

Each answer records what its prefill sent and what the tutor still had to read. `evals/reading.py` turns that into a report: rounds, tokens, time, and every read a better guess would have saved. It holds counts only, so it's safe to share. Read it before changing a budget, the threshold or the decider.
