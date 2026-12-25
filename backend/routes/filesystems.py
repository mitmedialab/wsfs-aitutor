"""Every file system somebody may reach, and what they may do in it.

A workspace is a file system that belongs to something (`WorkspaceKind`):
one person's work in an activity, a course, an activity, the tutor's own
files beside one person's conversation, or the notes every tutor of one
person keeps across a course. This module answers two questions about them,
and nothing else answers either:

- `access`: may this person read this file system, write it, or neither?
- `find`, `ensure_workspace` and `work_of`: which workspace is the one of this kind for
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

from functools import cache
from typing import Literal, Sequence, Unpack

from fastapi import HTTPException
from sqlalchemy import TIMESTAMP, BigInteger, Boolean, String, Uuid, column, text
from sqlalchemy.dialects.postgresql import insert
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.models.course import Course
from database.models.course_activity import CourseActivity
from database.models.workspace import SCOPES, Scope, Workspace, WorkspaceKind
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.associations import ID, get_id
from routes import roles
from utils.time import now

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
        "check something. The tutor writes them; the person reads them, and "
        "course staff may read and edit them."
    ),
    "memory": (
        "These are the notes every tutor keeps on one person across the whole "
        "course. The tutors write them; the person reads them, and course staff "
        "may read and edit them."
    ),
}
"""What a workspace of each kind is for: told to the tutor when a question is
asked in one that isn't somebody's work (`llms/tutor/briefing.py`), and shown
by the Files menu's pages."""


async def access(session: AsyncSession, user_id: ID, workspace_id: ID) -> Access | None:
    """What `user_id` may do in this workspace: `write`, `read`, or None for
    nothing at all (which is also the answer for a workspace that doesn't
    exist, so the two can't be told apart).

    ONE STATEMENT (`_FACTS`), read at one snapshot, then decided in Python by
    `_decide` -- the same rule `access_to_by_queries` states one query at a
    time, which remains the reference and the fallback for shapes the one
    statement does not cover."""
    params = {"workspace_id": workspace_id, "user_id": user_id}
    facts = (await session.exec(_facts_query(_BY_ID), params=params)).first()  # type: ignore[call-overload]
    if facts is None:
        return None
    if _needs_the_long_way(facts):
        workspace = (
            await session.exec(select(Workspace).where(Workspace.id == workspace_id))
        ).one_or_none()
        return None if workspace is None else await access_to_by_queries(session, user_id, workspace)
    return _decide(facts, user_id)


async def access_to(session: AsyncSession, user_id: ID, workspace: Workspace) -> Access | None:
    """`access`, for a workspace already read -- or never saved: the tutor
    asks it of probes it builds (`llms/tutor/mounts.py`), so the workspace's
    own columns are taken from the object, not the table."""
    [answer] = await access_to_each(session, user_id, [workspace])
    return answer


async def access_to_each(
    session: AsyncSession, user_id: ID, workspaces: Sequence[Workspace]
) -> list[Access | None]:
    """`access_to` each of these, in order, in one statement however many
    there are: a question to the tutor asks about every activity of a course."""
    if not workspaces:
        return []
    params = {
        "user_id": user_id,
        "ids": [one.id for one in workspaces],
        "kinds": [one.kind for one in workspaces],
        "course_ids": [one.course_id for one in workspaces],
        "activity_ids": [one.activity_id for one in workspaces],
        "for_workspace_ids": [one.for_workspace_id for one in workspaces],
        "owner_ids": [one.user_id for one in workspaces],
        "force_readonly_for_others": [one.force_readonly_for_others for one in workspaces],
    }
    rows = (await session.exec(_facts_query(_GIVEN), params=params)).all()  # type: ignore[call-overload]
    facts_by_place = {facts.place: facts for facts in rows}
    answers: list[Access | None] = []
    for place, workspace in enumerate(workspaces, start=1):
        facts = facts_by_place[place]
        if _needs_the_long_way(facts):
            answers.append(await access_to_by_queries(session, user_id, workspace))
        else:
            answers.append(_decide(facts, user_id))
    return answers


async def access_to_by_queries(
    session: AsyncSession, user_id: ID, workspace: Workspace
) -> Access | None:
    """The rule, one question at a time: the reference `_decide` is held to
    (`routes/__tests__/access_facts.py`), and what answers when the one
    statement cannot (`_needs_the_long_way`)."""
    kind = workspace.kind
    if kind == "work":
        assert workspace.activity_id is not None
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
            if not await are_guest_links_allowed(session, workspace.activity_id):
                return None
            if not await may_open_work(session, workspace.user_id, workspace.activity_id):
                return None
        elif not await may_open_work(session, user_id, workspace.activity_id):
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
        assert workspace.activity_id is not None
        return "read" if await may_open(session, user_id, workspace.activity_id) else None
    # `tutor` and `memory`: the person they are for, while in the course.
    if workspace.user_id != user_id:
        return None
    is_enrolled = await roles.role_in_course(session, user_id, course_id) is not None
    return "read" if is_enrolled else None


# -- the rule in one statement ---------------------------------------------------
#
# `access` is asked on every request to a workspace and on every stream
# heartbeat. Asked one question at a time it is about seven statements; here
# every fact the rule can need is read in one, at one snapshot, and `_decide`
# applies the same rule to them. Facts about the workspace's OWNER are read too,
# because a guest link lends the owner's standing and the peer-to-peer rule
# asks whether both are students.

_BY_ID = """(SELECT id, kind, course_id, activity_id, for_workspace_id,
                    user_id, force_readonly_for_others, 1 AS place
             FROM workspaces WHERE id = :workspace_id)"""

_GIVEN = """unnest(CAST(:ids AS uuid[]), CAST(:kinds AS varchar[]), CAST(:course_ids AS uuid[]),
                   CAST(:activity_ids AS uuid[]), CAST(:for_workspace_ids AS uuid[]), CAST(:owner_ids AS uuid[]),
                   CAST(:force_readonly_for_others AS boolean[])) WITH ORDINALITY"""

_FACTS = """
SELECT w.place, w.kind, w.user_id AS owner_id, w.force_readonly_for_others,
       sub.found IS NOT NULL AS subscribed, sub.by_guest_link,
       a.id IS NOT NULL AS activity_found, a.released_at, a.peer_to_peer,
       a.workspace_config,
       fw.for_workspace_id AS beside_is_beside,
       c.course_id,
       asker.platform_admin AS asker_admin, asker_role.role AS asker_role,
       EXISTS (SELECT 1 FROM activity_user_access_blocks b
               WHERE b.activity_id = w.activity_id AND b.user_id = :user_id) AS asker_user_blocked,
       EXISTS (SELECT 1 FROM activity_role_access_blocks b
               WHERE b.activity_id = w.activity_id AND b.role = asker_role.role) AS asker_role_blocked,
       owner.platform_admin AS owner_admin, owner_role.role AS owner_role,
       EXISTS (SELECT 1 FROM activity_user_access_blocks b
               WHERE b.activity_id = w.activity_id AND b.user_id = w.user_id) AS owner_user_blocked,
       EXISTS (SELECT 1 FROM activity_role_access_blocks b
               WHERE b.activity_id = w.activity_id AND b.role = owner_role.role) AS owner_role_blocked
FROM {workspace} AS w(id, kind, course_id, activity_id, for_workspace_id, user_id,
                      force_readonly_for_others, place)
LEFT JOIN LATERAL (SELECT true AS found, s.by_guest_link FROM workspace_subscriptions s
                   WHERE s.workspace_id = w.id AND s.user_id = :user_id LIMIT 1) AS sub ON true
LEFT JOIN course_activities a ON a.id = w.activity_id
LEFT JOIN workspaces fw ON fw.id = w.for_workspace_id
LEFT JOIN course_activities fa ON fa.id = fw.activity_id
CROSS JOIN LATERAL (SELECT CASE
        WHEN w.course_id IS NOT NULL THEN w.course_id
        WHEN w.activity_id IS NOT NULL THEN a.course_id
        WHEN w.for_workspace_id IS NOT NULL THEN
            CASE WHEN fw.course_id IS NOT NULL THEN fw.course_id
                 WHEN fw.activity_id IS NOT NULL THEN fa.course_id END
    END AS course_id) AS c
LEFT JOIN users asker ON asker.id = :user_id
LEFT JOIN LATERAL (SELECT e.role FROM course_enrollments e
                   WHERE e.user_id = :user_id AND e.course_id = c.course_id LIMIT 1) AS asker_role ON true
LEFT JOIN users owner ON owner.id = w.user_id
LEFT JOIN LATERAL (SELECT e.role FROM course_enrollments e
                   WHERE e.user_id = w.user_id AND e.course_id = c.course_id LIMIT 1) AS owner_role ON true
"""


@cache
def _facts_query(workspace: str):
    return text(_FACTS.format(workspace=workspace)).columns(
        column("place", BigInteger),
        column("kind", String),
        column("owner_id", Uuid),
        column("force_readonly_for_others", Boolean),
        column("subscribed", Boolean),
        column("by_guest_link", Boolean),
        column("activity_found", Boolean),
        column("released_at", TIMESTAMP(timezone=True)),
        column("peer_to_peer", Boolean),
        column("workspace_config", CourseActivity.__table__.c.workspace_config.type),  # type: ignore[attr-defined]
        column("beside_is_beside", Uuid),
        column("course_id", Uuid),
        column("asker_admin", Boolean),
        column("asker_role", String),
        column("asker_user_blocked", Boolean),
        column("asker_role_blocked", Boolean),
        column("owner_admin", Boolean),
        column("owner_role", String),
        column("owner_user_blocked", Boolean),
        column("owner_role_blocked", Boolean),
    )


def _needs_the_long_way(facts) -> bool:
    """Shapes the one statement does not answer exactly as the rule would:
    a tutor workspace beside another tutor workspace (`course_of` recurses
    further than the statement looks), and a person's work whose activity is
    gone (where the rule raises rather than answering)."""
    if facts.course_id is None and facts.beside_is_beside is not None:
        return True
    return facts.kind == "work" and not facts.activity_found


def _may_open(facts, who: Literal["asker", "owner"]) -> bool:
    """`roles.require_may_open`, from the facts about `who`."""
    role = getattr(facts, f"{who}_role")
    if not facts.activity_found or role is None:
        return False
    if getattr(facts, f"{who}_user_blocked") or getattr(facts, f"{who}_role_blocked"):
        return False
    admin = bool(getattr(facts, f"{who}_admin"))
    return roles.administers(admin, role) or facts.released_at <= now()


def _may_open_work(facts, who: Literal["asker", "owner"]) -> bool:
    return _may_open(facts, who) or bool(getattr(facts, f"{who}_admin"))


def _is_student(facts, who: Literal["asker", "owner"]) -> bool:
    return not roles.administers(bool(getattr(facts, f"{who}_admin")), getattr(facts, f"{who}_role"))


def _decide(facts, user_id: ID) -> Access | None:
    """`access_to_by_queries`, from facts already read. Keep the two in step:
    `routes/__tests__/access_facts.py` compares them across the role matrix."""
    if facts.kind == "work":
        if not facts.subscribed:
            return None
        is_owner = facts.owner_id == user_id
        if facts.by_guest_link:
            config = facts.workspace_config
            if not (config is not None and config.guest_links):
                return None
            if not _may_open_work(facts, "owner"):
                return None
        elif not _may_open_work(facts, "asker"):
            return None
        elif not is_owner and not facts.peer_to_peer and (
            facts.course_id is None or (_is_student(facts, "asker") and _is_student(facts, "owner"))
        ):
            return None
        if not is_owner and facts.force_readonly_for_others:
            return "read"
        return "write"

    if facts.course_id is None:
        return None
    if roles.administers(bool(facts.asker_admin), facts.asker_role):
        return "write"
    if facts.kind == "course":
        return "read" if facts.asker_role is not None else None
    if facts.kind == "activity":
        return "read" if _may_open(facts, "asker") else None
    if facts.owner_id != user_id:
        return None
    return "read" if facts.asker_role is not None else None


async def students_kept_apart(session: AsyncSession, user_id: ID, workspace: Workspace) -> bool:
    """Whether the PEER-TO-PEER RULE keeps `user_id` out of somebody else's
    work: both are students in its course ("student" by `roles.is_student_in`,
    so staff and platform admins never are), and its activity does not let
    students into each other's work (`CourseActivity.peer_to_peer`).

    Asked when somebody joins (`/workspace/subscribe`); every request after
    asks the same of what it has already read (`_decide`), so a classmate who
    joined while the activity allowed it is out from the next request after
    staff turn it off."""
    assert workspace.activity_id is not None and workspace.user_id is not None
    if await CourseActivity.Supports_Peer_to_Peer(session, workspace.activity_id):
        return False
    course_id = await roles.course_of_activity(session, workspace.activity_id)
    if course_id is None:
        return True
    return await roles.is_student_in(session, user_id, course_id) and await roles.is_student_in(
        session, workspace.user_id, course_id
    )


async def may_open(session: AsyncSession, user_id: ID, activity_id: ID) -> bool:
    """`roles.require_may_open`, as a yes or no."""
    try:
        await roles.require_may_open(session, user_id, activity_id)
    except HTTPException:
        return False
    return True


async def may_open_work(session: AsyncSession, user_id: ID, activity_id: ID) -> bool:
    """Whether somebody may be in a person's work in this activity, by the
    course: they may open the activity, or they are a platform admin (who
    administers every course, enrolled or not)."""
    if await may_open(session, user_id, activity_id):
        return True
    return await roles.is_platform_admin(session, user_id)


async def are_guest_links_allowed(session: AsyncSession, activity_id: ID) -> bool:
    """The activity's `WorkspaceConfig.guest_links`; False for no such activity."""
    config = (
        await session.exec(select(col(CourseActivity.workspace_config)).where(CourseActivity.id == activity_id))
    ).one_or_none()
    return config is not None and config.guest_links


async def course_of(session: AsyncSession, workspace: Workspace) -> ID | None:
    """The course a workspace of any kind belongs to; None if what it
    belongs to has gone."""
    if workspace.course_id is not None:
        return workspace.course_id
    if workspace.activity_id is not None:
        return await roles.course_of_activity(session, workspace.activity_id)
    if workspace.for_workspace_id is not None:
        beside = (
            await session.exec(select(Workspace).where(Workspace.id == workspace.for_workspace_id))
        ).one_or_none()
        return None if beside is None else await course_of(session, beside)
    return None


def _scope(kind: WorkspaceKind, scope: Scope) -> Scope:
    """The scope columns a kind needs, all of them and nothing else, or
    `ValueError`."""
    columns = SCOPES[kind]
    if set(scope) != columns:
        raise ValueError(f"a {kind} workspace is found by {sorted(columns)}, not {sorted(scope)}")
    return scope


async def find(session: AsyncSession, kind: WorkspaceKind, **scope: Unpack[Scope]) -> ID | None:
    """The workspace of this kind for this scope, if it has been made. There
    is one at most: the database holds every kind to that (`_one_per` in
    `database/models/workspace.py`)."""
    query = select(Workspace.id).where(Workspace.kind == kind)
    for column, value in _scope(kind, scope).items():
        query = query.where(getattr(Workspace, column) == value)
    return (await session.exec(query)).one_or_none()


async def work_of(session: AsyncSession, user_id: ID, activity_id: ID) -> ID | None:
    """A person's work in an activity, if they have any: the one
    `/workspace/default` opens (and makes, the first time), staff are shown,
    and the tutor reads from another activity. A person has one at most in
    each activity, so all of those find the same one."""
    return await find(session, "work", activity_id=activity_id, user_id=user_id)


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


async def ensure_workspace(session: AsyncSession, kind: WorkspaceKind, **scope: Unpack[Scope]) -> ID:
    """The workspace of this kind for this scope, made first if need be.

    Two callers that both find none both make it, and both get the same one:
    the insert does nothing on the kind's unique index, and the second read
    finds the first's. Commits. Does not check that anybody may have it; the
    caller has done that.

    Not for `work`, which is made with its owner's subscription to it, by
    the person's first open (`/workspace/default`)."""
    if kind == "work":
        raise ValueError("a person's work is made by their first open, with their subscription")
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


async def find_course_name(session: AsyncSession, course_id: ID) -> str | None:
    """A course's name; None for no such course."""
    return (await session.exec(select(Course.name).where(Course.id == course_id))).one_or_none()


async def find_activity_name(session: AsyncSession, activity_id: ID) -> str | None:
    """An activity's name; None for no such activity."""
    return (
        await session.exec(select(CourseActivity.name).where(CourseActivity.id == activity_id))
    ).one_or_none()
