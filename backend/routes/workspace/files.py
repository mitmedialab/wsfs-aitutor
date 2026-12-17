"""Opening a file system that isn't somebody's work: a course's or an
activity's own files, or the notes the tutor keeps for one person.

`GET /workspace/files` answers in the same shape as `/workspace/default/owner`,
so the app opens one exactly as it opens a person's work: the same editors,
the same chat, the same live rooms. What differs is decided here and in
`routes/filesystems.py`: who may open it (by course role, never by a share),
and whether they may change it (`readonly`).
"""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, HTTPException, status
from sqlmodel import select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.models.course_event import CourseEvent, WorkspaceConfig
from database.models.user import User
from database.models.workspace import Workspace
from database.sqlmodel_utils.associations import ID
from routes import filesystems, roles
from routes.dependencies import DBSessionDependency, UserIDDependency
from routes.workspace.endpoints import (
    DefaultWorkspaceForCourseEvent,
    DefaultWorkspaceForCourseEventOfUser,
    GetWorkspace,
    tutor_settings_for,
)
from utils.base58 import decode_uuid, encode_uuid

router = APIRouter(prefix="/workspace")

Opened = Literal["course", "activity", "tutor", "memory"]
"""The kinds `/workspace/files` opens: every kind but a person's work, which
`/workspace/default` opens."""

ABOUT: dict[Opened, str] = {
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
"""What each kind is for, said to the tutor when somebody asks a question
with one open, as `/workspace/default` says the activity's description."""


class OpenFiles:
    class Response(DefaultWorkspaceForCourseEventOfUser.Response):
        """`/workspace/default/owner`'s answer, for a file system that isn't
        somebody's work. `readonly` says whether the caller may change it."""

        kind: str
        """`course`, `activity`, `tutor` or `memory`."""
        title: str
        """What the app's header calls it."""


@router.get("/files", operation_id="workspace.files")
async def open_files(
    kind: Opened,
    db_session: DBSessionDependency,
    user_id: UserIDDependency,
    activity: str | None = None,
    course: str | None = None,
    user: str | None = None,
    model: str | None = None,
) -> OpenFiles.Response:
    """A course's or an activity's own files, or the tutor's notes on one
    person, made the first time anybody may open them.

    - `kind=course`: the course's, named by `course` (encoded) or by an
      `activity` in it;
    - `kind=activity`: the activity's, named by `activity` (slug or encoded id);
    - `kind=tutor`: the tutor's beside `user`'s work in `activity`;
    - `kind=memory`: what every tutor keeps across the course.

    `user` is an encoded id, the owner of the work these go with, and
    defaults to the caller. WHOSE NOTES they are is `filesystems.learner`,
    as for the tutor's own folders, so this opens the `/tutor` and `/memory`
    the tutor reads beside that work for the caller: staff naming a student
    get the student's; a classmate in the student's shared work gets their
    own, beside it. 403 unless the caller may read them
    (`routes/filesystems.access`), checked before anything is made, and for
    notes beside somebody else's work, unless the caller is in that work;
    404 for a tutor's notes beside work that doesn't exist yet; 400 for a
    missing argument.
    """
    owner = decode_uuid(user) if user else user_id
    event_id = (
        await DefaultWorkspaceForCourseEvent.ExtractCourseEventIDorThrow(activity, db_session)
        if activity
        else None
    )
    course_id = decode_uuid(course) if course else None
    if course_id is None and event_id is not None:
        course_id = await roles.course_of_event(db_session, event_id)
    if kind in ("course", "activity"):
        # Nobody's: whoever is named, these are the same files, and the
        # answer names nobody (it would tell the caller anybody's email).
        owner = user_id
    person = await filesystems.learner(db_session, user_id, owner, course_id)
    if person != owner and not await _in_work_of(db_session, user_id, owner, event_id):
        # Somebody else's work named by somebody who isn't staff: only for
        # somebody in it, whose own notes beside it these are.
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You may not open these files.",
        )

    scope: dict[str, ID]
    if kind == "course":
        if course_id is None:
            raise _needs("a course or an activity")
        scope = {"course_id": course_id}
    elif kind == "memory":
        if course_id is None:
            raise _needs("a course or an activity")
        scope = {"course_id": course_id, "user_id": person}
    elif kind == "activity":
        if event_id is None:
            raise _needs("an activity")
        scope = {"course_event_id": event_id}
    else:
        if event_id is None:
            raise _needs("an activity")
        work = await filesystems.work_of(db_session, owner, event_id)
        if work is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="There is no work in this activity to keep notes beside yet.",
            )
        scope = {"for_workspace_id": work, "user_id": person}

    level = await filesystems.access_to(
        db_session, user_id, Workspace(kind=kind, name="", **scope)
    )
    if level is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You may not open these files.",
        )
    existing_id = await filesystems.find(db_session, kind, **scope)
    workspace_id = existing_id or await filesystems.made(db_session, kind, **scope)

    course_name = (
        await filesystems.course_named(db_session, course_id) if course_id else None
    ) or ""
    event_name = (await filesystems.event_named(db_session, event_id) if event_id else None) or ""
    config = await CourseEvent.Get_Config(db_session, event_id) if event_id else None
    email = None
    if person != user_id:
        email = (await db_session.exec(select(User.email).where(User.id == person))).one_or_none()
    tutor = tutor_settings_for(model=model)
    readonly = level != "write"
    public = encode_uuid(workspace_id)

    return OpenFiles.Response(
        kind=kind,
        title=_title(kind, email),
        email=email,
        readonly=readonly,
        workspace_id=public,
        raw_workspace_id=workspace_id,
        workspace=GetWorkspace.Response(
            shared=False,
            peer_to_peer=False,
            public=public,
            private=public,
            name=filesystems.NAMES[kind],
            is_owner=False,
            config=config if config is not None else WorkspaceConfig(),
            user_id=encode_uuid(person),
            readonly_filesystem=readonly,
        ),
        course_name=course_name,
        course_event_name=event_name,
        course_event_description=ABOUT[kind],
        new=existing_id is None,
        starter_files=[],
        encoded_user_id=encode_uuid(user_id),
        model=None if tutor is None else tutor.model,
        thinking=None if tutor is None else tutor.thinking,
    )


async def _in_work_of(
    db_session: AsyncSession, user_id: ID, owner: ID, event_id: ID | None
) -> bool:
    """Whether `user_id` is in `owner`'s work in this activity: joined it,
    and still let in (`filesystems.access`)."""
    if event_id is None:
        return False
    work = await filesystems.work_of(db_session, owner, event_id)
    return work is not None and await filesystems.access(db_session, user_id, work) is not None


def _title(kind: Opened, email: str | None) -> str:
    """What the header calls these files, for the person or about somebody else."""
    if kind == "course":
        return "Course files"
    if kind == "activity":
        return "Activity files"
    if kind == "tutor":
        return f"Tutor's notes on {email}" if email else "Your tutor's notes"
    return f"Tutors' memory of {email}" if email else "What your tutors remember"


def _needs(what: str) -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST, detail=f"Say which: name {what}."
    )
