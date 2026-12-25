"""The one tutor: what a question's tutor is told, and what it is given.

THERE IS ONE TUTOR. Every question, whatever is on the student's screen, is
answered by the same tutor, briefed here in the same order:

  1. what every tutor is (`tutor.SYSTEM`), and what the caller said for this
     question (`UserQuery.system`), if anything;
  2. where the student is working, and what can't be done there
     (`surroundings.py`);
  3. its KITS (`kit.py`): the documents' when any is on screen, the workspace's, its own Python's when it runs code, and the
     folders';
  4. what it may do to the student's work (`CHANGES`);
  5. HOW TO TEACH: the files the settings list, in order (by default
     `/course/TUTOR.md` then `/activity/TUTOR.md`), with `DEFAULT_INSTRUCTIONS`
     standing in for the course's part where nothing from `/course/` says
     anything;
  6. where the question is asked, when that is not somebody's work, and who
     is asking, when that is course staff.

WHAT IS ON THE SCREEN DECIDES ONLY WHICH KITS. How the tutor behaves -- how
it teaches, what it may change, whether it keeps notes or runs code, which
model answers -- is the course's and the activity's to set
(`routes/tutor_settings.py` for the switches, the instruction files for the
prose), and never the editor's.

THE SAME FOR EVERY QUESTION IN AN ACTIVITY: everything said before the
conversation depends only on the activity, its settings, what kinds of thing
are on screen and who is asking, so a provider can serve it from its cache. What
changes from one question to the next -- where the person is, small
documents, the listing of the folders -- goes with the question,
decided in one place (`screen.build_up_front_context`): a slim picture, and
tools that fetch the rest.

THE INSTRUCTIONS ARE READ AS THE ASKER COULD READ THEM. They are files in
the course's and the activity's folders, which every student in the course
may open -- so staff should write nothing there they would not have a
student read -- and which a guest, come by a guest link, may not. A guest's
tutor would be taught by none of them, and by `DEFAULT_INSTRUCTIONS`; it doesn't
answer a guest at all (`tutor_settings.answers`).
"""

from __future__ import annotations

import base64
import asyncio
from dataclasses import dataclass, field, replace
from typing import Any, Awaitable, Callable, Mapping, Sequence, Unpack, cast
from uuid import UUID

from database.models.workspace import Scope, Workspace, WorkspaceKind
from llms.providers.base import Tool
from routes import filesystems, roles
from routes.dependencies import authorize_workspace_access
from routes.tutor_settings import TutorSettings
from utils.time import now
from wsfs.backend import Backend

from . import board, document, mounts, prefill, scratch, screen, surroundings, workspace
from .rounds import Preparer, ServerTool
from . import tutor as tutoring
from .contract import UserQuery
from .kit import Kit

DEFAULT_INSTRUCTIONS = """\
HOW TO TEACH. The course has not said, so:
- Be a tutor, not an answer key. Ask what they think, point at the step or \
the line that is off, and give the next hint rather than the whole solution \
-- unless they are clearly stuck after trying.
- When something is wrong, say what is wrong and why. When they are close, \
say what is already right before what is missing.
- The work is theirs. Do not rewrite it in your own style, or hand over a \
whole solution. Change it when they ask you to, or when a small change says \
it better than words.
- Be brief: answer the question that was asked, in the fewest words that \
answer it.\
"""
"""How the tutor teaches where the course has written no `TUTOR.md`: hint
first. A course that wants otherwise says so in its own."""

CHANGES: dict[str, str] = {
    "never": """\
YOU CANNOT CHANGE THE STUDENT'S WORK here: no tool you have changes it. When \
a change would help, say what to change and where, and let them make it.\
""",
    "offer": """\
THE STUDENT'S WORK IS THEIRS TO CHANGE. Each change you call for is offered \
to them as a card with Apply and Dismiss, and the tool's result says so: \
nothing has changed until they press Apply, and you will see whether they did \
when you next read it. Do not build on an offered change (a new item's id, a \
line you added) before then. Never tell them something is \
done; say in a sentence what you suggest and that they can apply it.\
""",
    "offer_or_apply": """\
THE STUDENT'S WORK IS THEIRS TO CHANGE. Unless they have let you change their \
files without asking, each change you call for is offered to them as a card \
with Apply and Dismiss, and the tool's result says so: nothing has changed \
until they press Apply, and you will see whether they did when you next read \
it. Do not build on an offered change (a new item's id, a line you added) \
before then. When the result says the change was made, it \
was. Either way, never tell them something is done unless the result said it \
was made; when it was offered, say in a sentence what you suggest and that \
they can apply it.\
""",
}
"""What the tutor is told it may do to the student's work, by
`TutorSettings.changes`."""

MOST_INSTRUCTIONS = 20_000
"""The most of one instruction file the tutor is told: a few pages. Past it, the
rest is cut, and the tutor is told so."""

STAFF_NOTICE = """\
YOU ARE ANSWERING COURSE STAFF -- an instructor or assistant -- not a student. \
The instructions above are for helping students; help staff directly, and in \
full.\
"""
"""Said last when the asker staffs the course and is not asking about their
own work -- where they would be trying the tutor out as a student would."""


def _frame(heading: str, text: str) -> str:
    """Instructions from staff, headed by where they come from."""
    body = text.strip()
    if len(body) > MOST_INSTRUCTIONS:
        body = body[:MOST_INSTRUCTIONS] + "\n…(cut: the rest is too long to be said)"
    return f"{heading}\n\n{body}"


@dataclass(frozen=True)
class InstructionFile:
    """One part of how the tutor is told to teach."""

    path: str | None
    """The file it is, as the settings name it; None for `DEFAULT_INSTRUCTIONS`."""
    text: str
    """What the tutor is told, heading and all."""


async def read_instruction_files(
    backend: Backend,
    paths: Sequence[str],
    course_id: UUID | None,
    activity_id: UUID | None,
    asker: UUID,
) -> list[InstructionFile]:
    """How to teach, as the tutor is told it: each of `paths` (in the
    course's files, `/course/...`, or the activity's, `/activity/...`) that
    is there, says anything, and that `asker` may read, in order; first,
    `DEFAULT_INSTRUCTIONS`, when nothing from `/course/` is among them. What the
    admin page previews, too (`routes/admin/activity.preview_instructions`)."""
    async with backend.database.session() as session:

        async def may_read(kind: WorkspaceKind, **scope: Unpack[Scope]) -> bool:
            probe = Workspace(kind=kind, name="", **scope)
            return await filesystems.access_to(session, asker, probe) is not None

        course_files = (
            await filesystems.find(session, "course", course_id=course_id)
            if course_id is not None and await may_read("course", course_id=course_id)
            else None
        )
        activity_files = (
            await filesystems.find(session, "activity", activity_id=activity_id)
            if activity_id is not None and await may_read("activity", activity_id=activity_id)
            else None
        )
    roots = {"/course/": course_files, "/activity/": activity_files}
    texts: list[tuple[str, str]] = []
    for path in paths:
        root = next((root for root in roots if path.startswith(root)), None)
        holder = None if root is None else roots[root]
        if root is None or holder is None:
            continue
        text = await workspace.text_at(backend, holder, path[len(root) :])
        if text and text.strip():
            texts.append((path, text))
    files: list[InstructionFile] = []
    # The course's part says how to teach; with none of it, the default does.
    if not any(path.startswith("/course/") for path, _ in texts):
        files.append(InstructionFile(path=None, text=DEFAULT_INSTRUCTIONS))
    for index, (path, text) in enumerate(texts):
        whose = "THE COURSE'S INSTRUCTIONS" if path.startswith("/course/") else "THIS ACTIVITY'S INSTRUCTIONS"
        heading = f"{whose}, from its staff ({path}). " + (
            "They say how to teach here: follow them."
            if index == 0
            else "Where they differ from what is above, follow these."
        )
        files.append(InstructionFile(path=path, text=_frame(heading, text)))
    return files


async def instructions(
    backend: Backend, here: Workspace, settings: TutorSettings, answers_staff: bool, asker: UUID
) -> list[str]:
    """How to teach, for a question asked in `here`: each file the
    settings list (`TutorSettings.instructions`: the activity's list, the
    course's, or `/course/TUTOR.md` then `/activity/TUTOR.md`) that says
    anything, in order, then where the question is asked and who is asking.
    A file that isn't there, or says nothing, is skipped. When nothing from
    `/course/` says anything, `DEFAULT_INSTRUCTIONS` comes first, in its place.
    See the module's docstring.

    ONLY WHAT THE ASKER COULD READ. The course's and the activity's
    instructions are files in their folders: an asker who may not open those
    (a guest, by a guest link) is not taught by them either, and gets the default -- the same answer
    their tutor gave before the server read any of this, and the same line
    the folders draw (`mounts.mounts_for`). A tutor told something can be
    talked into repeating it."""
    texts = [
        part.text
        for part in await read_instruction_files(
            backend, settings.instructions, settings.course_id, settings.activity_id, asker
        )
    ]
    if here.kind != "work":
        # A `WorkspaceKind`, though the column is a str: the database's scope
        # check (`workspaces_scope_check`) admits no other kind.
        kind = cast(WorkspaceKind, here.kind)
        texts.append(f"WHERE THIS QUESTION IS ASKED: {filesystems.ABOUT[kind]}")
    if answers_staff:
        texts.append(STAFF_NOTICE)
    return texts


@dataclass(frozen=True)
class Briefing:
    """Everything one question's tutor is given."""

    conversation: list[tutoring.ChatMessage]
    """The prompt: the system prompts, the conversation, and the question
    with what goes with it."""

    tools: list[Tool]
    server: dict[str, ServerTool]
    """The offered tools carried out here; the rest go to the browser."""

    preparers: dict[str, Preparer]
    """The offered browser tools the server adds to or checks first: `run_file`,
    and those that change a file."""

    pictures: Callable[[Sequence[str]], Awaitable[list[dict[str, Any]]]]
    """The pictures a tool's result names, as the model is shown them: only
    those the question's workspace, or one of the tutor's folders, holds."""

    prefilled: prefill.Record = field(default_factory=lambda: prefill.Record(outcome="rule"))
    """What went with the question, and what chose it: kept as `ChatPrefill`."""


async def brief_tutor(
    backend: Backend,
    conversation: list[tutoring.ChatMessage],
    query: UserQuery,
    asker: UUID,
    workspace_id: UUID,
    settings: TutorSettings,
    starter_metadata: Mapping[str, str] | None = None,
    prefilling: prefill.Settings = prefill.RULE_ONLY,
) -> Briefing:
    """The tutor for one question: its prompt, tools and where each is
    carried out, from what is on screen (`query`) and how the course and the
    activity set it up (`settings`). Where the person is goes with the
    question, as `screen.build_up_front_context` decides; `starter_metadata`
    names the markdown shown above a starter file
    (`screen.describe_screen`).

    A STRUCTURED DOCUMENT ON SCREEN BRINGS THE DOCUMENT KIT, told how to read
    the formats there; a whiteboard among them, the graph it can hold too."""
    async with backend.database.session() as session:
        here = await session.get(Workspace, workspace_id)
        assert here is not None, "asked in a workspace the route found"
        folders = await mounts.mounts_for(session, asker, workspace_id, notes=settings.notes)
        is_staff = settings.course_id is not None and await roles.may_administer_course(
            session, asker, settings.course_id
        )
    learner = mounts.learner_of(folders, asker)
    answers_staff = is_staff and not (here.kind == "work" and here.user_id == asker and learner == asker)
    view = workspace.TutorView(
        backend=backend,
        workspace_id=workspace_id,
        user_id=asker,
        workspace_snapshot_id=query.workspace_snapshot_id,
        authorize=authorize_workspace_access,
        asked_at=now(),
        folders=folders,
        author_label=mounts.author_label(backend.database.session, asker, workspace_id, folders),
    )
    writer = mounts.FolderWriter(view=view, mounts=folders, asker=asker)
    contents = screen.ScreenContents.from_query(query)

    # The layout says what the student sees: in `chat`, none of their files,
    # so nothing the tutor proposes there could be seen to be applied; in
    # `file_and_chat`, one, and only it may change.
    may_change = settings.changes != "never" and settings.layout != "chat"
    only = settings.layout_file if settings.layout == "file_and_chat" else None
    kits: list[Kit] = []
    formats = {file.editor.kind for file in contents.files}
    if formats:
        kits.append(document.kit(may_change, formats))
    if screen.BOARD in formats:
        kits.append(board.GRAPH_KIT)
    kits.append(workspace.kit(may_change, only))
    if settings.runs_code:
        kits.append(scratch.KIT)
    if folders:
        kits.append(mounts.kit(settings.notes, settings.runs_code))
    tools = [tool for one in kits for tool in one.tools]
    tool_names = {tool.name for tool in tools}

    async def read_file(tool_input: dict[str, Any]) -> dict[str, Any]:
        return await screen.read_file(view, contents, tool_input)

    candidates: dict[str, ServerTool] = {
        **workspace.server_tools(view),
        **mounts.server_tools(writer),
        "read_file": read_file,
        "show_graph": board.show_graph,
    }
    server = {name: tool for name, tool in candidates.items() if name in tool_names}
    preparers: dict[str, Preparer] = {"run_file": writer.prepare_run} if "run_file" in tool_names else {}
    preparers |= {name: writer.prepare_change for name in workspace.CHANGE_TOOLS if name in tool_names}
    if only is not None and "propose_edit" in tool_names:
        preparers["propose_edit"] = workspace.only_edits(only)

    # The course's instructions are read while the prefill chooses and reads.
    taught, up_front = await asyncio.gather(
        instructions(backend, here, settings, answers_staff, asker),
        screen.build_up_front_context(view, query, folders, starter_metadata, conversation, prefilling),
    )
    systems = [
        surroundings.SYSTEM,
        *(one.system for one in kits),
        CHANGES[settings.changes if may_change else "never"],
        *taught,
    ]
    prompt = _add_to_question(_add_systems(conversation, systems), up_front.text, up_front.images)
    holders = [workspace_id, *dict.fromkeys(one.workspace for one in folders if one.workspace is not None)]

    async def show_pictures(digests: Sequence[str]) -> list[dict[str, Any]]:
        return await pictures(backend, holders, digests)

    return Briefing(
        conversation=prompt,
        tools=tools,
        server=server,
        preparers=preparers,
        pictures=show_pictures,
        prefilled=up_front.record,
    )


def _add_systems(conversation: list[tutoring.ChatMessage], systems: Sequence[str]) -> list[tutoring.ChatMessage]:
    """The prompt, with `systems` after every system prompt already there and
    before the conversation."""
    before = [one for one in conversation if one.role == "system"]
    rest = [one for one in conversation if one.role != "system"]
    return [*before, *(tutoring.ChatMessage(role="system", text=text) for text in systems), *rest]


def _add_to_question(
    conversation: list[tutoring.ChatMessage], text: str, pictures: Sequence[tutoring.Image] = ()
) -> list[tutoring.ChatMessage]:
    """The prompt, with `text` (and `pictures`) added to the question -- not
    stored with it: a later question carries its own, as it carries the files
    on screen."""
    *before, question = conversation
    return [
        *before,
        replace(question, text=f"{question.text}\n\n{text}", images=(*question.images, *pictures)),
    ]


async def pictures(backend: Backend, holders: Sequence[UUID], digests: Sequence[str]) -> list[dict[str, Any]]:
    """Pictures a tool's result names, as a model is shown them: only those
    one of `holders` holds -- the question's workspace, and the tutor's
    folders, whose image files `read_file` shows."""
    parts: list[dict[str, Any]] = []
    for digest in digests:
        image = await screen.load_owned_picture(backend, holders, digest)
        if image is None:
            continue
        base64_text = base64.b64encode(image.data).decode()
        parts.append({"type": "image_url", "image_url": {"url": f"data:{image.mime};base64,{base64_text}"}})
    return parts
