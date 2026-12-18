"""The one tutor: what a question's tutor is told, and what it is given.

THERE IS ONE TUTOR. Every question, whatever is on the student's screen, is
answered by the same tutor, briefed here in the same order:

  1. what every tutor is (`tutor.SYSTEM`), and what the caller said for this
     question (`Asking.system`), if anything;
  2. its KITS (`kit.py`): the open board's or document's, the workspace's,
     its own Python's when it runs code, and the folders';
  3. what it may do to the student's work (`CHANGES`);
  4. HOW TO TEACH: the course's instructions (`/course/TUTOR.md`), or
     `DEFAULT_TEACHING` where the course has written none, then the
     activity's (`/activity/TUTOR.md`, or the activity's description where
     it has none) -- the narrower read last;
  5. where the question is asked, when that is not somebody's work, and who
     is asking, when that is course staff.

WHAT IS ON THE SCREEN DECIDES ONLY WHICH KITS. How the tutor behaves -- how
it teaches, what it may change, whether it keeps notes or runs code, which
model answers -- is the course's and the activity's to set
(`routes/tutor_settings.py` for the switches, `TUTOR.md` for the prose), and
never the editor's.

THE SAME FOR EVERY QUESTION IN AN ACTIVITY: everything said before the
conversation depends only on the activity, its settings, what kind of thing
is open and who is asking, so a provider can serve it from its cache. What
changes from one question to the next -- the board, the document, the
listing of the folders -- goes with the question.

`TUTOR.md` IS READ AS THE ASKER COULD READ IT. The instructions are files
in the course's and the activity's folders, which every student in the
course may open -- so staff should write nothing there they would not have a
student read -- and which a guest, come by a guest link, may not. A guest's
tutor is taught by neither, nor by the activity's description, which a
guest is not sent either; it teaches by `DEFAULT_TEACHING`.
"""

from __future__ import annotations

import base64
from dataclasses import dataclass, replace
from typing import Any, Sequence
from uuid import UUID

from sqlmodel import col, select

from database.models.course_event import CourseEvent
from database.models.workspace import Workspace, WorkspaceKind
from llms.providers.base import Tool
from routes import filesystems, roles
from routes.dependencies import authorize_workspace_access
from routes.tutor_settings import TutorSettings
from utils.time import now
from wsfs.backend import Backend
from wsfs.main import referenced_by

from . import board, document, mounts, scratch, workspace
from . import tutor as tutoring
from .contract import Asking, BoardShown, DocumentShown
from .kit import Kit

DEFAULT_TEACHING = """\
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
in what is open with their next message. Do not build on an offered change (a \
new item's id, a line you added) before then. Never tell them something is \
done; say in a sentence what you suggest and that they can apply it.\
""",
    "offer_or_apply": """\
THE STUDENT'S WORK IS THEIRS TO CHANGE. Unless they have let you change their \
files without asking, each change you call for is offered to them as a card \
with Apply and Dismiss, and the tool's result says so: nothing has changed \
until they press Apply, and you will see whether they did in what is open \
with their next message. Do not build on an offered change (a new item's id, \
a line you added) before then. When the result says the change was made, it \
was. Either way, never tell them something is done unless the result said it \
was made; when it was offered, say in a sentence what you suggest and that \
they can apply it.\
""",
}
"""What the tutor is told it may do to the student's work, by
`TutorSettings.changes`."""

INSTRUCTIONS_FILE = "TUTOR.md"
"""The file in the course's and the activity's own files that says how the
tutor teaches there."""

MOST_INSTRUCTIONS = 20_000
"""The most of one `TUTOR.md` the tutor is told: a few pages. Past it, the
rest is cut, and the tutor is told so."""

STAFF_ASKING = """\
YOU ARE ANSWERING COURSE STAFF -- an instructor or assistant -- not a student. \
The instructions above are for helping students; help staff directly, and in \
full.\
"""
"""Said last when the asker staffs the course and is not asking about their
own work -- where they would be trying the tutor out as a student would."""


def _framed(heading: str, text: str) -> str:
    """Instructions from staff, headed by where they come from."""
    body = text.strip()
    if len(body) > MOST_INSTRUCTIONS:
        body = body[:MOST_INSTRUCTIONS] + "\n…(cut: the rest is too long to be said)"
    return f"{heading}\n\n{body}"


async def instructions(
    backend: Backend, here: Workspace, settings: TutorSettings, staff_asking: bool, asker: UUID
) -> list[str]:
    """How to teach, for a question asked in `here`: the course's
    instructions or the default, the activity's, where the question is
    asked, and who is asking, in that order. See the module's docstring.

    ONLY WHAT THE ASKER COULD READ. The course's and the activity's
    instructions are files in their folders, and the description is the
    activity's: an asker who may not open those (a guest, by a guest link)
    is not taught by them either, and gets the default -- the same answer
    their tutor gave before the server read any of this, and the same line
    the folders draw (`mounts.mounts_for`). A tutor told something can be
    talked into repeating it."""
    said: list[str] = []
    async with backend.database.session() as session:

        async def readable(kind: WorkspaceKind, **scope: UUID) -> bool:
            probe = Workspace(kind=kind, name="", **scope)
            return await filesystems.access_to(session, asker, probe) is not None

        course_files = (
            await filesystems.find(session, "course", course_id=settings.course_id)
            if settings.course_id is not None and await readable("course", course_id=settings.course_id)
            else None
        )
        activity_readable = settings.course_event_id is not None and await readable(
            "activity", course_event_id=settings.course_event_id
        )
        activity_files = (
            await filesystems.find(session, "activity", course_event_id=settings.course_event_id)
            if activity_readable
            else None
        )
        description = (
            (
                await session.exec(
                    select(CourseEvent.description).where(col(CourseEvent.id) == settings.course_event_id)
                )
            ).one_or_none()
            if activity_readable and here.kind == "work"
            else None
        )
    course_text = await workspace.text_at(backend, course_files, INSTRUCTIONS_FILE) if course_files else None
    if course_text and course_text.strip():
        said.append(
            _framed(
                f"THE COURSE'S INSTRUCTIONS, from its staff (/course/{INSTRUCTIONS_FILE}). They say how "
                "to teach here: follow them.",
                course_text,
            )
        )
    else:
        said.append(DEFAULT_TEACHING)
    activity_text = (
        await workspace.text_at(backend, activity_files, INSTRUCTIONS_FILE) if activity_files else None
    )
    if activity_text and activity_text.strip():
        said.append(
            _framed(
                f"THIS ACTIVITY'S INSTRUCTIONS, from its staff (/activity/{INSTRUCTIONS_FILE}). Where "
                "they differ from what is above, follow these.",
                activity_text,
            )
        )
    elif description and description.strip():
        said.append(
            _framed(
                "THIS ACTIVITY'S INSTRUCTIONS, from its staff (its description). Where they differ "
                "from what is above, follow these.",
                description,
            )
        )
    if here.kind != "work":
        said.append(f"WHERE THIS QUESTION IS ASKED: {filesystems.ABOUT[here.kind]}")
    if staff_asking:
        said.append(STAFF_ASKING)
    return said


@dataclass(frozen=True)
class Briefing:
    """Everything one question's tutor is given."""

    conversation: list[tutoring.Said]
    """The prompt: the system prompts, the conversation, and the question
    with what goes with it."""

    tools: list[Tool]
    server: dict[str, tutoring.ServerTool]
    """The offered tools carried out here; the rest go to the browser."""

    preparers: dict[str, tutoring.Preparer]
    """The offered browser tools the server adds to first (`run_file`)."""


async def briefing_for(
    backend: Backend,
    conversation: list[tutoring.Said],
    request: Asking,
    asker: UUID,
    workspace_id: UUID,
    settings: TutorSettings,
) -> Briefing:
    """The tutor for one question: its prompt, tools and where each is
    carried out, from what is open (`request`) and how the course and the
    activity set it up (`settings`)."""
    async with backend.database.session() as session:
        here = await session.get(Workspace, workspace_id)
        assert here is not None, "asked in a workspace the route found"
        folders = await mounts.mounts_for(session, asker, workspace_id, notes=settings.notes)
        is_staff = settings.course_id is not None and await roles.may_administer_course(
            session, asker, settings.course_id
        )
    learner = mounts.learner_of(folders, asker)
    staff_asking = is_staff and not (here.kind == "work" and here.user_id == asker and learner == asker)
    view = workspace.TutorView(
        backend=backend,
        workspace_id=workspace_id,
        user_id=asker,
        snapshot=request.snapshot,
        authorize=authorize_workspace_access,
        asked_at=now(),
        folders=folders,
        author_label=mounts.author_label(backend.database.session, asker, workspace_id, folders),
    )
    writer = mounts.FolderWriter(view=view, mounts=folders, asker=asker)

    may_change = settings.changes != "never"
    kits: list[Kit] = []
    if request.board is not None:
        kits.append(board.kit(may_change))
    elif request.document is not None:
        kits.append(document.kit(may_change))
    kits.append(workspace.kit(may_change))
    if settings.runs_code:
        kits.append(scratch.KIT)
    if folders:
        kits.append(mounts.kit(settings.notes, settings.runs_code))
    tools = [tool for one in kits for tool in one.tools]
    offered = {tool.name for tool in tools}

    available: dict[str, tutoring.ServerTool] = {**workspace.server_tools(view), **mounts.server_tools(writer)}
    if request.board is not None:
        available["show_graph"] = board.shown_graph
    server = {name: carried for name, carried in available.items() if name in offered}
    preparers: dict[str, tutoring.Preparer] = {"run_file": writer.prepare_run} if "run_file" in offered else {}

    systems = [
        *(one.system for one in kits),
        CHANGES[settings.changes],
        *await instructions(backend, here, settings, staff_asking, asker),
    ]
    briefed = _with_systems(conversation, systems)
    if folders:
        briefed = _with_question(briefed, await mounts.listing(view, folders))
    if request.board is not None:
        briefed = await _with_board(backend, briefed, request.board, workspace_id)
    elif request.document is not None:
        briefed = await _with_document(backend, briefed, request.document, workspace_id)
    return Briefing(conversation=briefed, tools=tools, server=server, preparers=preparers)


def _with_systems(conversation: list[tutoring.Said], systems: Sequence[str]) -> list[tutoring.Said]:
    """The prompt, with `systems` after every system prompt already there and
    before the conversation."""
    before = [one for one in conversation if one.role == "system"]
    rest = [one for one in conversation if one.role != "system"]
    return [*before, *(tutoring.Said(role="system", text=text) for text in systems), *rest]


def _with_question(
    conversation: list[tutoring.Said], text: str, pictures: Sequence[tutoring.Image] = ()
) -> list[tutoring.Said]:
    """The prompt, with `text` (and `pictures`) added to the question -- not
    stored with it: a later question carries its own, as it carries the files
    on screen."""
    *before, question = conversation
    return [
        *before,
        replace(question, text=f"{question.text}\n\n{text}", images=(*question.images, *pictures)),
    ]


async def _owned_picture(backend: Backend, workspace_id: UUID, digest: str) -> tutoring.Image | None:
    """A picture this workspace holds, fitted for a model -- or nothing."""
    async with backend.database.session() as session:
        if not await referenced_by(backend, session, workspace_id, digest):
            return None
    if not await backend.blobs.holds(digest):
        return None
    return tutoring.fitted(f"{digest[:12]}.png", "image/png", await backend.blobs.read(digest))


async def pictures(backend: Backend, workspace_id: UUID, digests: Sequence[str]) -> list[dict[str, Any]]:
    """Pictures a tool's result names, as a model is shown them: only those
    this workspace holds."""
    parts: list[dict[str, Any]] = []
    for digest in digests:
        image = await _owned_picture(backend, workspace_id, digest)
        if image is None:
            continue
        base64_text = base64.b64encode(image.data).decode()
        parts.append({"type": "image_url", "image_url": {"url": f"data:{image.mime};base64,{base64_text}"}})
    return parts


async def _with_board(
    backend: Backend, conversation: list[tutoring.Said], shown: BoardShown, workspace_id: UUID
) -> list[tutoring.Said]:
    """The prompt, with the board's description and picture on the question."""
    picture = await _owned_picture(backend, workspace_id, shown.picture) if shown.picture else None
    described = board.describe_board(shown.path, shown.summary, picture is not None)
    return _with_question(conversation, described, [picture] if picture else [])


async def _with_document(
    backend: Backend, conversation: list[tutoring.Said], shown: DocumentShown, workspace_id: UUID
) -> list[tutoring.Said]:
    """The prompt, with the document's text, description and picture on the
    question."""
    picture = await _owned_picture(backend, workspace_id, shown.picture) if shown.picture else None
    described = document.describe_document(
        shown.path, shown.format, shown.text, shown.description, picture is not None
    )
    return _with_question(conversation, described, [picture] if picture else [])
