"""What changed in the files on a person's screen since they last asked.

A QUESTION SHOWS THE FILES AS THEY ARE NOW, and what the tutor remembers of
them is only what it said about them then: a past turn carries no files
(`conversation._read_earlier_turns`). So a student who does what they were
told and asks "is that it?" shows it a right answer and a memory of a wrong
one, and nothing says which came first. In a simulated class it told such
students that their fix had not saved, or that its own diagnosis had been
wrong. `describe_changes` says it: the lines that differ from the snapshot
their last question was asked at.
"""

from __future__ import annotations

import difflib

from sqlmodel import col, desc, select

from . import workspace as workspace_kit
from .contract import UserQuery
from .models import ChatQuestion

MOST_CHANGED = 2_000
"""How many characters of changed lines go with one question, over all its
files: some 600 tokens. A file whose changes are more than what is left is
counted instead; its text, if small, is with the question anyway."""

MOST_COMPARED = 300
"""How many lines, between the first that differs and the last, are compared
one by one. More are only counted: comparing takes the square of their number
at worst, and that many would not be shown."""

_HEAD = (
    "[Changed since their last question. What you said of these before was about them as they were then: "
    "- marks a line that was there, + one that is there now.]"
)


async def describe_changes(view: workspace_kit.TutorView, query: UserQuery) -> str:
    """How the files on screen differ from the last question's, in screen
    order; empty when none does, or there is nothing to compare."""
    then = await _files_when_last_asked(view, query)
    if then is None:
        return ""
    current = {file.entry: file for file in (await view.student_files()).files.values()}
    lines: list[str] = []
    left = MOST_CHANGED
    for entry, kind in {file.entry: file.editor.kind for file in query.files_on_screen}.items():
        file, before = current.get(entry), then.get(entry)
        if file is None or (before is not None and before.content_version == file.content_version):
            continue
        if before is None:
            lines.append(f"{file.path}: not there then")
            continue
        old, new = None, None
        # A board's file is the drawing tool's records: they say nothing to a reader.
        if kind != "board" and before.content_version is not None and file.content_version is not None:
            texts = await view.texts_of(entry, [before.content_version, file.content_version])
            old, new = texts.get(before.content_version), texts.get(file.content_version)
        if old is None or new is None:
            lines.append(f"{file.path}: changed")
            continue
        gone, added, changed = _compare(old, new)
        if not gone and not added:
            continue
        size = sum(len(line) + 1 for line in changed)
        if not changed or size > left:
            lines.append(f"{file.path}: too much to show: {_lines(gone)} gone, {_lines(added)} new")
            continue
        left -= size
        lines.extend([f"{file.path}:", *changed])
    return "\n".join([_HEAD, *lines]) if lines else ""


async def _files_when_last_asked(
    view: workspace_kit.TutorView, query: UserQuery
) -> dict[object, workspace_kit._File] | None:  # pyright: ignore[reportPrivateUsage]
    """The files at the snapshot of this person's last question here, by
    entry; None without one."""
    earlier = [
        col(ChatQuestion.workspace_id) == view.workspace_id,
        col(ChatQuestion.user_id) == view.user_id,
        col(ChatQuestion.id) != query.message_id,
    ]
    if view.asked_at is not None:
        earlier.append(col(ChatQuestion.timestamp) < view.asked_at)
    async with view.backend.database.session() as session:
        snapshot = (
            await session.exec(
                select(ChatQuestion.snapshot).where(*earlier).order_by(desc(col(ChatQuestion.timestamp))).limit(1)
            )
        ).first()
        files = await workspace_kit._files_at_snapshot(  # pyright: ignore[reportPrivateUsage]
            session, view.backend.schema, view.workspace_id, view.user_id, snapshot
        )
    return None if files is None else {file.entry: file for file in files.files.values()}


def _compare(old: str, new: str) -> tuple[int, int, list[str]]:
    """How many lines are gone and new, and those lines, each stretch under
    the line it is at now -- none of them when there are too many to compare."""
    before, after = old.splitlines(), new.splitlines()
    start = 0
    while start < min(len(before), len(after)) and before[start] == after[start]:
        start += 1
    end = 0
    while end < min(len(before), len(after)) - start and before[-1 - end] == after[-1 - end]:
        end += 1
    before, after = before[start : len(before) - end], after[start : len(after) - end]
    if max(len(before), len(after)) > MOST_COMPARED:
        return len(before), len(after), []
    gone, added, out = 0, 0, list[str]()
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, before, after, autojunk=False).get_opcodes():
        if tag == "equal":
            continue
        gone, added = gone + i2 - i1, added + j2 - j1
        out.append(f"@@ line {start + j1 + 1} @@")
        out.extend(f"-{line}" for line in before[i1:i2])
        out.extend(f"+{line}" for line in after[j1:j2])
    return gone, added, out


def _lines(count: int) -> str:
    return f"{count} line{'' if count == 1 else 's'}"
