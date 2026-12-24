# Asking the tutor: one question, many rounds of tools
<!-- nav: The tutor -->

```video
name: student-asks-the-tutor
poster: 35
caption: The student asks why the program crashes. The code on screen and the run's output go with the question, so the tutor reads one more file, stats.py, highlights line 3 in the browser, and answers with a hint. Asked to fix it, the tutor offers a change on a card; the student applies it and the lab runs to the end.
```

Do it yourself: run `tour/demo.sh state student`, press Run, then ask *Why does my program crash?* and *Can you fix it?* The words come from the stand-in (`tour/stand-in-model/script.json`). Everything else is the real app: the route, the tool loop, both kinds of tools, the card, and the undo.

This chapter follows one question through the loop. The next two look closer at what goes with it, and at files that aren't code.

## Asking

The chat (`Assistant.svelte`) hands the question to the conversation's `ask`. Besides the text, it sends **what is on screen**: which files are open, which lines are in view, the cursor, the tabs behind, and the id of a **snapshot**, the workspace as this student had it when they pressed Submit.

```snippet
file: frontend/src/lib/tutor/conversation.svelte.ts
from: const { message_id: messageId, token, sent } = await workspace.tutor.ask({
to: await this.#follow(workspace, token, messageId, screen);
mark: workspace_snapshot_id
mark: files_on_screen
mark: background_tab_paths
```

Asking is **two calls**. `POST /chat` writes the question down, starts the answer, and returns at once with a token, and with what went to the tutor (`sent`). Then the browser follows the answer as a server-sent stream (`#follow`). A student who closes the tab has still asked, and the answer is still written down.

## The route: check, record, brief, start

`ask` in `backend/llms/tutor/routes.py` is long because it checks a lot, but it does four things in order. A browser that got no answer sends its question again, so the first look is whether it has been asked already, and if it has been answered, that answer is given again:

```snippet
file: backend/llms/tutor/routes.py
from: is_asked = await tutoring.has_question(
to: return place.receipt
```

It checks that this person may ask this model at this level, and may spend it (`limits.py`). Then it writes the question down, unless it is there already, and marks its answer as begun:

```snippet
file: backend/llms/tutor/routes.py
from: query = await tutoring.only_what_is_here(
to: await session.commit()
mark: if not is_asked:
mark: await recorder.begin(
```

If the course has the tutor off, or the asker isn't in the course, the answer is a sentence saying so. Otherwise it briefs the tutor and starts the answer, which goes on by itself:

```snippet
file: backend/llms/tutor/routes.py
from: tutor_briefing = await briefing.brief_tutor(
to: tutor_briefing.preparers,
mark: briefing.brief_tutor(
mark: generations.start_with_tools(
```

`record`, which it hands over, is what writes the answer down at the end, with its timing, its tokens and what went with the question.

The model and thinking level are the course's (`routes/tutor_settings.py`). A question may name another model only when the asker is staff trying models out. Standing instructions (`system`) are staff-only too, because how the tutor teaches is the course's `TUTOR.md`, which you'll see in the teacher's chapter.

## The briefing: which tools, run where

There is one tutor. What is on screen decides which **kits** of tools a question gets. Every question gets the workspace's kit, for reading files and offering changes to code. A structured document on screen (a deck, a notebook, a whiteboard) adds the document kit. The activity's settings decide whether tools that change the student's files are offered at all:

```snippet
file: backend/llms/tutor/briefing.py
from: may_change = settings.changes != "never" and settings.layout != "chat"
to: preparers["propose_edit"] = workspace.only_edits(only)
mark: kits.append(workspace.kit(may_change, only))
mark: server = {name: tool
```

A tool is a name, a description the model reads, and a JSON Schema for its input. That's all the model ever sees of it:

```snippet
file: backend/llms/tutor/workspace.py
from:         name="read_file",
to: "required": ["path"],
mark: "picture": {
```

Some tools run **on the server**: `read_file` and `read_run_output` read the snapshot from the database. Others run **in the browser**: `show_lines` highlights lines, `propose_edit` draws a card. A tool with a server function is a server tool. The server tools are bound to this one question's view of the workspace:

```snippet
file: backend/llms/tutor/workspace.py
from: def server_tools(view: TutorView) -> Mapping[str, ServerTool]:
to: }
```

## The loop: ask the model, carry out its calls, ask again

`Generations._converse` is the heart of the tutor. Each round streams the model's words to the student and collects its tool calls. Each call is then carried out: on the server, or sent down the answer stream to the browser, which posts the result back to `POST /chat/tools`. The results go back to the model for the next round. After twelve rounds, or when the answer has used the tokens it may, the model is asked to finish in words, and if it calls a tool all the same it is asked again with no call allowed. So every answer ends in words. One call is carried out like this:

```snippet
file: backend/llms/tutor/generations.py
from: async def _carry_out(
to: await generation.add_event({"type": "tool_result", "id": call.id, **result})
mark: is_offered = call.name in offered_names
mark: generation.expect(call.id), TOOL_WAIT_SECONDS
mark: run_server_tool(server[call.name], call.input)
```

Note the guard: **only what was offered is carried out**. A model can name a tool the course left out, and that call must never reach the browser.

### A server tool

`read_run_output` reads the latest runs recorded for the workspace (the `execute` transactions from the first chapter), and says if the file has changed since:

```snippet
file: backend/llms/tutor/workspace.py
from: async def read_run_output(self, tool_input: dict[str, Any]) -> dict[str, Any]:
to: "Newest first.
mark: _may_read()
```

Every server tool starts with `_may_read()`, the same rule the routes use. A student removed from the course mid-question gets nothing more.

A tool's input is written by a model, so a tool that **runs** its input has to stop by itself. `search_files` takes a regular expression, and a short one can take hours to match. It is given two seconds for the whole search, off the event loop, and then the model is told to try a simpler one:

```snippet
file: backend/llms/tutor/workspace.py
from: started = time.monotonic()
to: seconds_left -=
mark: except TimeoutError
```

### A browser tool

`propose_edit` never changes anything on its own. It checks that the text to replace is in the file **exactly once**, as the student has it now, and answers the model at once that a card was offered. The change happens only if the student presses Apply, which checks again. With the student's consent switch on, it applies at once and says so.

```snippet
file: frontend/src/lib/tutor/code.svelte.ts
from: if (name === "propose_edit") {
to: return failure(`Unknown tool: ${name}`);
mark: placeOf(text, find)
mark: changesWithoutAsking
```

Its tests are a table: each row is a call and what must come of it.

```snippet
file: frontend/src/lib/tutor/code.svelte.ts
from: export type Proposals = Table<
to: >;
```

```run
cd frontend && npx vitest run src/lib/tutor/code.svelte.ts
DEV_ID=tour ./backend/cli/quicktest.sh backend/llms/tutor/__tests__/tool_rounds.py
DEV_ID=tour ./backend/cli/quicktest.sh backend/llms/tutor/__tests__/workspace_tools.py -k "latest_runs"
```

## How the stand-in plays a model

To see the loop without a model, look at what the stand-in does with each request. Every round is a fresh `POST /v1/messages` carrying the whole conversation so far. The stand-in counts the assistant turns after the student's question to know which round it's on:

```snippet
file: tour/stand-in-model/server.py
from: def what_to_do(body: dict[str, Any]) -> dict[str, Any]:
to: return step
mark: step["tool"] not in offered
```

So to watch the backend carry out a tool of your own, add a scenario that calls it and ask the question. The last chapter does exactly that.

## Measuring the tutor for real: evals

`backend/llms/tutor/evals/` runs whole conversations through the tutor's own route: a course, a student, their files, then each question. A tool the server sends to the browser is carried out by a stand-in browser, and the checks read back what the route recorded. The same scenarios run three ways. **Scripted** (`scripted.py`) needs no model and runs with every test. **Live** (`live.py`) runs against real models with a judge model scoring a rubric. It needs keys and is skipped without them. **Replayed** plays back a recorded run without keys:

```snippet
file: backend/llms/tutor/evals/__tests__/live.py
from: """The scenarios against real models
to: """
```

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/llms/tutor/evals/__tests__/scripted.py
```
