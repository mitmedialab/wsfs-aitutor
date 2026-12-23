# The teacher shapes the activity: settings are files
<!-- nav: Settings -->

```video
name: teacher-shapes-the-activity
poster: 25
caption: The course's instructor opens the lab's own files from the admin page. settings.json opens as a form; they name the tutor's chat and watch the server put it into effect. Then the course's TUTOR.md.
```

Try it with `tour/demo.sh state teacher`. The first link opens the same panel.

A course's and an activity's settings **are files**: `/course/settings.json` and `/activity/settings.json`, in a workspace of their own. Staff edit them like any other file, and the app draws a form from the file's JSON Schema. Every saved version is checked and, if it's valid, **projected into the database**. One direction only: file to database. That one idea explains most of what you'll see in this part of the code. History, undo, two staff typing at once and the tutor reading the settings all come free with the file system.

```snippet
file: backend/routes/settings_files.py
from: THE FILE IS WHERE THEY ARE SET.
to: effect: the version before stays,
```

## The schema is a Pydantic model

What a setting is, what the form calls it, and what it may be are one class. Its `title` and `description` are what the teacher reads in the form:

```snippet
file: backend/routes/settings_files.py
from: class ActivitySettings(BaseModel):
to: description="Students may share their work with classmates, who may join it.",
```

A file the app acts on is registered as a `Watch`: a kind of workspace, a name at its root, a title, the function that applies a version, and its schema:

```snippet
file: backend/routes/settings_files.py
from: WATCHES: tuple[Watch, ...] = (
to: )
```

## Applying a version

`apply_activity` parses the whole version, collects every problem (schema, time zone, a name another activity has), and changes **nothing** if there is one. The problems are kept beside the file, each at its JSON pointer, and the form shows them at the field:

```snippet
file: backend/routes/settings_files.py
from: async def apply_activity(session: AsyncSession, workspace_id: UUID, text: str | None) -> list[Problem]:
to: problems.append(UNIQUENESS_PROBLEMS[ONE_NAME_PER_COURSE].model_copy())
```

The tests say it plainly. What the file says takes effect:

```snippet
file: backend/routes/__tests__/settings_files.py
from: async def test_what_the_file_says_takes_effect(
to: assert (settings.layout, settings.layout_file) == ("file_and_chat", "main.py")
```

And all or nothing: one problem, and the version before stays in effect:

```snippet
file: backend/routes/__tests__/settings_files.py
from: async def test_a_version_with_a_problem_changes_nothing_and_says_where(
to: assert (await _row(test_session, activity_id)).peer_to_peer is True
```

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/routes/__tests__/settings_files.py
DEV_ID=tour node e2e/browser/settings-status.mjs   # two staff pages: one breaks it, the other fixes it, both told live
```

## In the browser: a form over the file's text

The form (`frontend/src/lib/editors/settings/`) is drawn from the schema the server sends with the watched-file list. Each field's change is the smallest edit to the file's **text**, through the same shared document as the raw JSON. So two staff (one in the form, one in the text) keep both their typing:

```snippet
file: frontend/src/lib/editors/settings/README.md
from: ## Editing
to: change, whoever made it.
```

## TUTOR.md: how the tutor teaches here

The settings say what the tutor may *do*. How it should *teach* is prose, in `/course/TUTOR.md` and `/activity/TUTOR.md`. On every question, the briefing reads each instruction file the settings list that the asker may read, frames it with whose it is, and puts it among the system prompts:

```snippet
file: backend/llms/tutor/briefing.py
from: files: list[InstructionFile] = []
to: return files
```

The tour's course says this, and it's why the tutor in the videos answers with a hint and a question rather than the fix:

```snippet
file: tour/lib/world.mjs
from: "TUTOR.md": `# How to tutor in this course
to: `,
```

The admin page's preview (under the settings form) shows the teacher exactly what the tutor is told. Its test:

```run
DEV_ID=tour ./backend/cli/quicktest.sh backend/routes/__tests__/settings_files.py -k preview
```

[TUTOR.md](TUTOR.md#how-a-course-sets-its-tutor-up) lists every tutor setting and where each is decided: the course, then the activity.
