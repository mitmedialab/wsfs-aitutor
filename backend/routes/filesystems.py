"""Every file system somebody may reach, and what they may do in it.

A workspace is a file system that belongs to something (`WorkspaceKind`):
one person's work in an activity, a course, an activity, the tutor's own
files beside one person's conversation, or the notes every tutor of one
person keeps across a course. This module answers two questions about them,
and nothing else answers either:

- `access`: may this person read this file system, write it, or neither?
- `find`, `made` and `work_of`: which workspace is the one of this kind for
  this scope? `learner` says whose `tutor` and `memory` go with a person's
  work, for whoever is looking at it.

WHO MAY DO WHAT, by kind (`access`):

| kind | writes | reads |
| --- | --- | --- |
| `work` | its owner, and whoever joined it, while they may open its activity; a guest, while the activity allows guest links and the owner may open it | joined, when the owner made it read-only for others |
| `course` | course staff | everyone enrolled in the course |
| `activity` | course staff | everyone who may open the activity |
| `tutor` | course staff; the tutor, for its person | the person it is for, while enrolled in the course |
| `memory` | course staff; the tutor, for its person | the person it is for, while enrolled in the course |

"Course staff" is `roles.may_administer_course`: the course's assistants and
instructors, and platform admins. The tutor is not a caller here: it writes
in-process on behalf of the person asking, and only ever into that person's
own `tutor` and `memory` workspaces (`llms/tutor/mounts.py`).

WORK NEEDS A SUBSCRIPTION AND THE COURSE. Holding a `WorkspaceSubscription`
(the owner's, or one joining made) is not enough by itself: its holder must
also be a platform admin or pass `roles.require_may_open` for the workspace's
activity -- enrolled in its course, not blocked, and for a student, once it
has opened -- and a student in another student's work needs the activity to
be peer-to-peer (`students_kept_apart`). So somebody taken out of the course,
or blocked from the activity, loses the workspace from the next request, its
owner included, and a classmate loses it when staff turn peer-to-peer off. The one
exception is a subscription made by opening a GUEST LINK (`by_guest_link`):
the link was the permission, so it needs no enrollment, only that the activity
still allows guest links and that the workspace's owner may still be in it
-- a link lends its owner's standing, and ends with it. Revoking the link
deletes those subscriptions (`routes/workspace/guest_links.py`).

EVERYBODY READS WHAT THEIR TUTOR READS. A person can get their tutor to
repeat anything it can read, so hiding a file from the person while showing
it to their tutor would hide nothing. That is why a student may read the
course's and the activity's files, and the notes kept about them: course
files are no place for an answer key, and the notes are open to the person
they are about.

NOTHING IS CACHED. Every answer is read from the database, so a role changed,
an activity's release passing, or a workspace made read-only holds from the next
request.
"""

from __future__ import annotations

from typing import Literal

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.dialects.postgresql import insert
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.models.course import Course
from database.models.course_event import CourseEvent
from database.models.workspace import SCOPES, Workspace, WorkspaceKind
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.associations import ID, get_id
from routes import roles

Access = Literal["read", "write"]
"""What somebody may do in a file system: read it, or read and write it."""

NAMES: dict[WorkspaceKind, str] = {
    "work": "Work",
    "course": "Course files",
    "activity": "Activity files",
    "tutor": "Tutor's notes",
    "memory": "Tutor's memory",
}
"""The name a workspace of each kind is made with, shown in its header."""

ABOUT: dict[WorkspaceKind, str] = {
    "work": "This is one person's work in an activity.",
    "course": (
        "These are the course's own files: its syllabus, guides and anything "
        "else its staff keep for the whole course. Staff write them; everybody "
        "in the course, and every tutor, reads them."
    ),
    "activity": (
        "These are one activity's own files: guides and notes its staff keep "
        "for it. Staff write them; everybody who may open the activity, and "
        "every tutor in it, reads them."
    ),
    "tutor": (
        "These are the tutor's own files beside one person's work in one "
        "activity: its notes on how that work is going, and code it ran to "
        "check something. The tutor writes them; the person and course staff "
        "read them."
    ),
    "memory": (
        "These are the notes every tutor keeps on one person across the whole "
        "course. The tutors write them; the person and course staff read them."
    ),
}
"""What a workspace of each kind is for: told to the tutor when a question is
asked in one that isn't somebody's work (`llms/tutor/briefing.py`), and shown
by the Files menu's pages."""


async def access(session: AsyncSession, user_id: ID, workspace_id: ID) -> Access | None:
    """What `user_id` may do in this workspace: `write`, `read`, or None for
    nothing at all (which is also the answer for a workspace that doesn't
    exist, so the two can't be told apart)."""
    workspace = (
        await session.exec(select(Workspace).where(Workspace.id == workspace_id))
    ).one_or_none()
    if workspace is None:
        return None
    return await access_to(session, user_id, workspace)


async def access_to(session: AsyncSession, user_id: ID, workspace: Workspace) -> Access | None:
    """`access`, for a workspace already read."""
    kind = workspace.kind
    if kind == "work":
        assert workspace.course_event_id is not None
        subscription = (
            await session.exec(
                select(WorkspaceSubscription.id, WorkspaceSubscription.by_guest_link)
                .where(WorkspaceSubscription.workspace_id == workspace.id)
                .where(WorkspaceSubscription.user_id == user_id)
            )
        ).first()
        if subscription is None:
            return None
        _, by_guest_link = subscription
        if by_guest_link:
            # The link lends the owner's standing: it ends with theirs.
            assert workspace.user_id is not None
            if not await guest_links_allowed(session, workspace.course_event_id):
                return None
            if not await may_open_work(session, workspace.user_id, workspace.course_event_id):
                return None
        elif not await may_open_work(session, user_id, workspace.course_event_id):
            return None
        elif workspace.user_id != user_id and await students_kept_apart(session, user_id, workspace):
            return None
        if workspace.user_id != user_id and workspace.force_readonly_for_others:
            return "read"
        return "write"

    course_id = await course_of(session, workspace)
    if course_id is None:
        return None
    if await roles.may_administer_course(session, user_id, course_id):
        return "write"

    if kind == "course":
        role = await roles.role_in_course(session, user_id, course_id)
        return "read" if role is not None else None
    if kind == "activity":
        assert workspace.course_event_id is not None
        return "read" if await may_open(session, user_id, workspace.course_event_id) else None
    # `tutor` and `memory`: the person they are for, while in the course.
    if workspace.user_id != user_id:
        return None
    is_enrolled = await roles.role_in_course(session, user_id, course_id) is not None
    return "read" if is_enrolled else None


async def students_kept_apart(session: AsyncSession, user_id: ID, workspace: Workspace) -> bool:
    """Whether the PEER-TO-PEER RULE keeps `user_id` out of somebody else's
    work: both are students in its course ("student" by `roles.is_student_in`,
    so staff and platform admins never are), and its activity does not let
    students into each other's work (`CourseEvent.peer_to_peer`).

    Asked when somebody joins (`/workspace/subscribe`) and on every request
    after (`access_to`), so a classmate who joined while the activity allowed
    it is out from the next request after staff turn it off."""
    assert workspace.course_event_id is not None and workspace.user_id is not None
    if await CourseEvent.Supports_Peer_to_Peer(session, workspace.course_event_id):
        return False
    course_id = await roles.course_of_event(session, workspace.course_event_id)
    if course_id is None:
        return True
    return await roles.is_student_in(session, user_id, course_id) and await roles.is_student_in(
        session, workspace.user_id, course_id
    )


async def may_open(session: AsyncSession, user_id: ID, course_event_id: ID) -> bool:
    """`roles.require_may_open`, as a yes or no."""
    try:
        await roles.require_may_open(session, user_id, course_event_id)
    except HTTPException:
        return False
    return True


async def may_open_work(session: AsyncSession, user_id: ID, course_event_id: ID) -> bool:
    """Whether somebody may be in a person's work in this activity, by the
    course: they may open the activity, or they are a platform admin (who
    administers every course, enrolled or not)."""
    if await may_open(session, user_id, course_event_id):
        return True
    return await roles.is_platform_admin(session, user_id)


async def guest_links_allowed(session: AsyncSession, course_event_id: ID) -> bool:
    """The activity's `WorkspaceConfig.guest_links`; False for no such activity."""
    config = (
        await session.exec(select(CourseEvent.workspace_config).where(CourseEvent.id == course_event_id))
    ).one_or_none()
    return config is not None and config.guest_links


async def course_of(session: AsyncSession, workspace: Workspace) -> ID | None:
    """The course a workspace of any kind belongs to; None if what it
    belongs to has gone."""
    if workspace.course_id is not None:
        return workspace.course_id
    if workspace.course_event_id is not None:
        return await roles.course_of_event(session, workspace.course_event_id)
    if workspace.for_workspace_id is not None:
        beside = (
            await session.exec(select(Workspace).where(Workspace.id == workspace.for_workspace_id))
        ).one_or_none()
        return None if beside is None else await course_of(session, beside)
    return None


def _scope(kind: WorkspaceKind, scope: dict[str, ID]) -> dict[str, ID]:
    """The scope columns a kind needs, all of them and nothing else, or
    `ValueError`."""
    columns = SCOPES[kind]
    if set(scope) != columns:
        raise ValueError(f"a {kind} workspace is found by {sorted(columns)}, not {sorted(scope)}")
    return scope


async def find(session: AsyncSession, kind: WorkspaceKind, **scope: ID) -> ID | None:
    """The workspace of this kind for this scope, if it has been made.

    Not for `work`, which has no rule of one per scope: a person's work in
    an activity is `work_of`."""
    if kind == "work":
        raise ValueError("a person's work in an activity is found by work_of")
    query = select(Workspace.id).where(Workspace.kind == kind)
    for column, value in _scope(kind, scope).items():
        query = query.where(getattr(Workspace, column) == value)
    return (await session.exec(query)).one_or_none()


async def work_of(session: AsyncSession, user_id: ID, course_event_id: ID) -> ID | None:
    """A person's work in an activity, if they have any: the one
    `/workspace/default` opens, staff are shown, and the tutor reads from
    another activity. Every one of those finds it here, so they agree.

    THE SAME ONE EVERY TIME, even where there are two. The app makes one per
    person per activity (`/workspace/default`, one open at a time), but the
    database does not hold anybody to one: `/workspace/create` makes another,
    and so did two first opens at once before `/workspace/default` took a
    lock. Unordered, which of two came back would be whichever Postgres read
    first -- a row moves when it is updated, so sharing one could swap them.
    Ordered by id, it is always the same one: not the oldest (an id says
    nothing of when), but never a different one from one request to the
    next."""
    return (
        await session.exec(
            select(Workspace.id)
            .where(Workspace.kind == "work")
            .where(Workspace.course_event_id == course_event_id)
            .where(Workspace.user_id == user_id)
            .order_by(col(Workspace.id))
            .limit(1)
        )
    ).first()


async def learner(session: AsyncSession, viewer: ID, owner: ID, course_id: ID | None) -> ID:
    """Whose `tutor` and `memory` go with `owner`'s work when `viewer` looks
    at it: the person whose learning the tutor's notes are about.

    - the owner, looking at their own work: theirs;
    - course staff (and platform admins), looking at a student's: THE
      STUDENT'S. Staff are there about the student, and the notes they want
      are the student's; their own beside somebody else's work would be
      notes on the instructor, kept as if they were a student. The tutor
      reads the student's then, and writes none of them
      (`llms/tutor/mounts.py`);
    - anybody else in it (a classmate who joined, a guest): their own. Each
      person in a shared workspace has their own conversation, and their
      tutor keeps its own notes on them.

    The tutor's folders and the Files menu both ask this, so the `/tutor`
    the tutor reads is the `/tutor` the person can open."""
    if viewer == owner or course_id is None:
        return viewer
    if await roles.may_administer_course(session, viewer, course_id):
        return owner
    return viewer


async def made(session: AsyncSession, kind: WorkspaceKind, **scope: ID) -> ID:
    """The workspace of this kind for this scope, made first if need be.

    Two callers that both find none both make it, and both get the same one:
    the insert does nothing on the kind's unique index, and the second read
    finds the first's. Commits. Does not check that anybody may have it; the
    caller has done that."""
    workspace_id = await find(session, kind, **scope)
    if workspace_id is not None:
        return workspace_id
    columns = _scope(kind, scope)
    await session.exec(
        insert(Workspace)
        .values(id=get_id(), kind=kind, name=NAMES[kind], **columns)
        .on_conflict_do_nothing(
            index_elements=sorted(columns),
            index_where=text(f"kind = '{kind}'"),
        )
    )
    await session.commit()
    workspace_id = await find(session, kind, **scope)
    assert workspace_id is not None, f"no {kind} workspace after making one"
    return workspace_id


async def course_named(session: AsyncSession, course_id: ID) -> str | None:
    """A course's name; None for no such course."""
    return (await session.exec(select(Course.name).where(Course.id == course_id))).one_or_none()


async def event_named(session: AsyncSession, course_event_id: ID) -> str | None:
    """An activity's name; None for no such activity."""
    return (
        await session.exec(select(CourseEvent.name).where(CourseEvent.id == course_event_id))
    ).one_or_none()
