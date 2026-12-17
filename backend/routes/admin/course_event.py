"""Administering activities (course events): making, copying and changing
them, their settings, slugs, associations and access blocks.

Every route here answers a platform admin, or the staff of the activity's
course (`routes.roles.require_course` / `require_event`), and 403s anybody
else. Ids are encoded (`utils.base58`).

RELEASES ARE SET AS A WALL CLOCK READS THEM. A route that sets when an
activity opens to students takes `release_local` (`2027-01-05T09:00`, no
offset) and `time_zone` (`America/New_York`), and the server works out the
instant (`utils.time.wall_clock_to_instant`, which also says what happens
to a time the clocks skip or repeat). The browser does no time-zone
arithmetic. An unknown zone, or a time that isn't one, is a 422 that says
what was wrong. Answers carry the stored release as `routes.course_event.Release`.
"""

from database.models.course import Course, with_models
from database.models.course_enrollment import COURSE_ROLES
from database.models.file_system import StarterFile, StarterFileMetaData
from database.models.user import User
from database.models.course_event import (
    CourseEvent,
    CourseEventRoleAccessBlock,
    CourseEventUserAccessBlock,
    WorkspaceConfig,
    CourseEventSlug,
)
from database.models.relationships import CoursEventAssociation
from database.sqlmodel_utils.locks import one_at_a_time
from routes.admin.auth import admin_prefix
from routes.admin.file_system import get_existing
from routes.course_event import (
    CourseEventEntry,
    Release,
    event_to_entry,
    release_fields,
    release_of,
)
from llms.tutor.deployed import TUTOR
from routes import roles
from routes.tutor_settings import require_offered
from routes.dependencies import DBSessionDependency, CourseAdminIDDependency
from routes.workspace import guest_links
from utils.base58 import encode_uuid, decode_uuid
from utils.time import now, wall_clock_to_instant, zone_named

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
from sqlmodel import select, col
from slugify import slugify


from datetime import datetime
from typing import Any, Dict, Literal, List

router = APIRouter(prefix=admin_prefix)


def release_from(release_local: str | None, time_zone: str) -> tuple[datetime, str]:
    """The instant a clock in `time_zone` reads `release_local` (now, when
    it is None), and the zone's name to store: an old name a browser gives
    is stored as the zone's name now (`utils.time.RENAMED_ZONES`). 422,
    saying what was wrong, for an unknown zone (checked either way) or a
    time that isn't one."""
    try:
        zone = zone_named(time_zone).key
        if release_local is None:
            return now(), zone
        return wall_clock_to_instant(release_local, zone), zone
    except ValueError as reason:
        raise HTTPException(status_code=422, detail=str(reason))


class CreateCourseEvent:
    class Request(BaseModel):
        course_id: str
        """The course's encoded id."""
        name: str
        """Unique within the course."""
        description: str
        """What the tutor is told about the activity."""
        chat_endpoint: str
        """Unused: kept for the column of the same name."""
        release_local: str | None = None
        """When students may open it, as a clock in `time_zone` reads it:
        `2027-01-05T09:00`, no offset. Left out: now."""
        time_zone: str = "UTC"
        """The IANA zone `release_local` is read in, and the release is
        shown in afterwards: `America/New_York`."""
        error_on_duplicate: bool = False
        """True: a name the course already has is a 409. False: that
        activity is answered, as if just made, with its own release."""

    class Response(Release):
        id: str
        """The activity's encoded id."""
        slug: str | None
        """Its slug, which links open it by. Null only for an existing
        activity that has none."""


async def assign_slug(db: DBSessionDependency, course_event: CourseEvent) -> str:
    """Give a new course event the slug of its name, or the first of
    `<slug>-1`, `<slug>-2`, ... that no other event has.

    ONE AT A TIME PER NAME. Two activities named alike (in two courses, say)
    made at once would both find the same slug free, and the second's would
    clash with the first's on the slugs' unique index -- and be dropped
    without a word, while this answered the slug it never got. So the slug
    is chosen under a lock on its base, held until it is committed."""
    base_slug = slugify(course_event.name, lowercase=True)
    await one_at_a_time(db, "course-event-slug", base_slug)

    existing_slugs = set(
        (
            await db.exec(
                select(CourseEventSlug.slug).where(
                    col(CourseEventSlug.slug).like(f"{base_slug}%")
                )
            )
        ).all()
    )

    n = 0
    candidate: str
    while True:
        candidate = f"{base_slug}-{n}" if n > 0 else base_slug
        if candidate not in existing_slugs:
            break
        n += 1

    slug_row = await CourseEventSlug.Try_Create(
        db, CourseEventSlug(course_event_id=course_event.id, slug=candidate)
    )
    if slug_row is None:
        raise HTTPException(status_code=500, detail=f"The slug {candidate!r} could not be given.")
    return candidate


@router.get("/for_course", operation_id="course_events.for_course")
async def get_course_events_for_course(
    course_id_str: str, db_session: DBSessionDependency, user_id: CourseAdminIDDependency
) -> List[CourseEventEntry]:
    """A course's activities, every one marked available, whatever its
    release."""
    course_id = decode_uuid(course_id_str)
    await roles.require_course(db_session, user_id, course_id)
    current = now()

    query = select(CourseEvent).where(CourseEvent.course_id == course_id)
    course_events = (await db_session.exec(query)).all()

    return [event_to_entry(event, False, current) for event in course_events]


@router.post("/course_event/create", operation_id="course_event.create")
async def create_course_event(
    request: CreateCourseEvent.Request,
    db: DBSessionDependency,
    user_id: CourseAdminIDDependency,
) -> CreateCourseEvent.Response:
    """A new activity in a course, released when `release_local` says, with
    a slug made from its name (see `assign_slug`). 422 for a release that
    can't be read (see the top of this module)."""
    course_id = decode_uuid(request.course_id)
    await roles.require_course(db, user_id, course_id)
    released_at, time_zone = release_from(request.release_local, request.time_zone)
    # Two of the same name at once would both find none: one at a time, until
    # the activity is committed.
    await one_at_a_time(db, "course-event-name", course_id, request.name)
    existing = (
        await CourseEvent.Get(
            db,
            lambda cls: cls.course_id == course_id,
            lambda cls: cls.name == request.name,
        )
    ).one_or_none()

    if existing:
        if not request.error_on_duplicate:
            maybe_slug = (
                await db.exec(
                    select(CourseEventSlug.slug).where(
                        CourseEventSlug.course_event_id == existing.id
                    )
                )
            ).one_or_none()
            return CreateCourseEvent.Response(
                id=encode_uuid(existing.id), slug=maybe_slug, **release_of(existing)
            )
        raise HTTPException(status_code=409, detail="Course event already exists")

    course_event = await CourseEvent(
        course_id=course_id,
        name=request.name,
        description=request.description,
        chat_endpoint=request.chat_endpoint,
        released_at=released_at,
        time_zone=time_zone,
    ).create(db)

    slug = await assign_slug(db, course_event)

    return CreateCourseEvent.Response(
        id=encode_uuid(course_event.id), slug=slug, **release_of(course_event)
    )


class CloneCourseEvent:
    class Request(BaseModel):
        course_event_id: str
        """The course event to copy."""
        name: str
        """The copy's name: it must be free in the course the copy goes to."""
        course_id: str | None = None
        """The course the copy goes to; by default, the original's."""
        release_local: str | None = None
        """When students may open the copy, as a clock in `time_zone` reads
        it: `2027-01-11T09:00`. Left out: now."""
        time_zone: str | None = None
        """The IANA zone `release_local` is read in; by default, the
        original's."""

    class Response(Release):
        id: str
        slug: str
        starter_files: int


@router.post("/course_event/clone", operation_id="course_event.clone")
async def clone_course_event(
    request: CloneCourseEvent.Request,
    db: DBSessionDependency,
    user_id: CourseAdminIDDependency,
) -> CloneCourseEvent.Response:
    """A new course event with the original's description, settings and
    starter files (with their metadata), a release of its own, and a slug of
    its own. Workspaces, access blocks and associations stay with the
    original: they belong to the people and the course events of its own run.

    Course staff may copy an event of a course they staff into a course they
    staff (the same one, or another); a platform admin, any into any."""
    name = request.name.strip()
    if not name:
        raise HTTPException(status_code=422, detail="The copy needs a name")

    await roles.require_event(db, user_id, decode_uuid(request.course_event_id))
    source = (
        await CourseEvent.Get(
            db, lambda cls: cls.id == decode_uuid(request.course_event_id)
        )
    ).one_or_none()
    if source is None:
        raise HTTPException(status_code=404, detail="Course event not found")

    released_at, time_zone = release_from(
        request.release_local,
        source.time_zone if request.time_zone is None else request.time_zone,
    )

    course_id = (
        source.course_id if request.course_id is None else decode_uuid(request.course_id)
    )
    await roles.require_course(db, user_id, course_id)
    course = (await Course.Get(db, lambda cls: cls.id == course_id)).one_or_none()
    if course is None:
        raise HTTPException(status_code=404, detail="Course not found")

    await one_at_a_time(db, "course-event-name", course_id, name)
    namesake = (
        await CourseEvent.Get(
            db,
            lambda cls: cls.course_id == course_id,
            lambda cls: cls.name == name,
        )
    ).one_or_none()
    if namesake is not None:
        raise HTTPException(
            status_code=409, detail="That course already has a course event of that name"
        )

    files = await get_existing(request.course_event_id, db)
    config = (
        None
        if source.workspace_config is None
        else WorkspaceConfig(**source.workspace_config.model_dump())
    )

    copy = await CourseEvent(
        course_id=course_id,
        name=name,
        description=source.description,
        chat_endpoint=source.chat_endpoint,
        peer_to_peer=source.peer_to_peer,
        workspace_config=config,
        released_at=released_at,
        time_zone=time_zone,
    ).create(db)

    for file, metadata in files:
        new_file = await StarterFile(
            course_event_id=copy.id, path=file.path, content=file.content
        ).create(db)
        if metadata is not None:
            await StarterFileMetaData(
                starter_file_id=new_file.id, content=metadata.content
            ).create(db)

    slug = await assign_slug(db, copy)

    return CloneCourseEvent.Response(
        id=encode_uuid(copy.id), slug=slug, starter_files=len(files), **release_of(copy)
    )


class AssociateCourseEvent:
    class Request(BaseModel):
        support: str
        """The encoded id of the activity whose work is shown."""
        target: str
        """The encoded id of the activity it is shown beside."""

    class Response(BaseModel):
        id: str
        """The association's encoded id."""


@router.post("/course_event/associate", operation_id="course_event.associate")
async def associate_course_event(
    request: AssociateCourseEvent.Request,
    db: DBSessionDependency,
    user_id: CourseAdminIDDependency,
):
    """Show one activity's work beside another's. Associating twice is
    harmless. The caller must administer both activities' courses.
    Answers `AssociateCourseEvent.Response`."""
    supporting_course_id = decode_uuid(request.support)
    course_event_id = decode_uuid(request.target)
    # Both ends: an association shows one activity's work beside the other's.
    await roles.require_event(db, user_id, course_event_id)
    await roles.require_event(db, user_id, supporting_course_id)
    association = await CoursEventAssociation(
        supporting_course_event_id=supporting_course_id, course_event_id=course_event_id
    ).get_or_create(
        db,
        lambda cls: cls.supporting_course_event_id == supporting_course_id,
        lambda cls: cls.course_event_id == course_event_id,
    )
    return AssociateCourseEvent.Response(id=encode_uuid(association.id))


class GetCourseEventAssociations:
    class Response(BaseModel):
        class Entry(BaseModel):
            name: str
            """The supporting activity's name."""
            course_event_id: str
            """The supporting activity's encoded id."""

        associations: list[Entry]


@router.get("/course_event/associations", operation_id="course_event.associations")
async def get_associations(
    course_event_id_str: str, db: DBSessionDependency, user_id: CourseAdminIDDependency
):
    """The activities whose work is shown beside this one's. Answers
    `GetCourseEventAssociations.Response`."""
    course_event_id = decode_uuid(course_event_id_str)
    await roles.require_event(db, user_id, course_event_id)
    associations = await CoursEventAssociation.Get_Associations(db, course_event_id)
    return GetCourseEventAssociations.Response(
        associations=[
            GetCourseEventAssociations.Response.Entry(
                name=association.name, course_event_id=encode_uuid(association.id)
            )
            for association in associations
        ]
    )


class PostDescription:
    class Request(BaseModel):
        course_event_id: str
        """The activity's encoded id."""
        description: str
        """What the tutor is told about the activity."""


@router.post("/description", operation_id="course_event.description.post")
async def set_course_event_description(
    request: PostDescription.Request,
    db_session: DBSessionDependency,
    user_id: CourseAdminIDDependency,
):
    """Replace an activity's description. 404 if there is no such activity."""
    await roles.require_event(db_session, user_id, decode_uuid(request.course_event_id))
    course_event = (
        await CourseEvent.Get(
            db_session, lambda cls: cls.id == decode_uuid(request.course_event_id)
        )
    ).one_or_none()
    if not course_event:
        raise HTTPException(status_code=404, detail="Course event not found")
    course_event.description = request.description
    await db_session.commit()


@router.get("/workspace/config/schema", operation_id="workspace.config.schema")
async def get_workspace_config_schema() -> dict[str, Any]:
    """`WorkspaceConfig`'s JSON schema, which the admin page draws its form
    from, with the models this server offers as the tutor's model's choices.
    Asks for no sign-in.

    Titled and described for the staff who read the form, not with the
    class's docstring, which is written for whoever reads the code."""
    schema = with_models(WorkspaceConfig.model_json_schema(), list(TUTOR.offered))
    schema["title"] = "Workspace settings for the activity"
    schema["description"] = (
        "Settings for every student's workspace in this activity. The tutor's settings here "
        "hold over the course's (Course tutor settings)."
    )
    return schema


@router.get("/workspace/config", operation_id="workspace.config.get")
async def get_workspace_config(
    course_event_id: str,
    db_session: DBSessionDependency,
    user_id: CourseAdminIDDependency,
) -> WorkspaceConfig:
    """An activity's settings, or the defaults when none are set."""
    await roles.require_event(db_session, user_id, decode_uuid(course_event_id))
    config = await CourseEvent.Get_Config(db_session, decode_uuid(course_event_id))
    return (
        WorkspaceConfig(**config.model_dump())
        if config is not None
        else WorkspaceConfig()
    )


class SetConfigRequest(BaseModel):
    course_event_id: str
    """The activity's encoded id."""
    config: WorkspaceConfig
    """The whole of the new settings: a field left out takes its default."""


@router.post("/workspace/config", operation_id="workspace.config.set")
async def set_workspace_config(
    request: SetConfigRequest,
    db_session: DBSessionDependency,
    user_id: CourseAdminIDDependency,
) -> WorkspaceConfig:
    """Replace an activity's settings, and answer them as stored. 404 if
    there is no such activity; 500 if what reads back is not what was sent.

    Turning `guest_links` off revokes every guest link in the activity, in
    the same transaction, so turning it on again later brings none of them
    back (`routes/workspace/guest_links.revoke_in_activity`)."""
    course_event_id = decode_uuid(request.course_event_id)
    await roles.require_event(db_session, user_id, course_event_id)
    require_offered(request.config.tutor)
    result = (
        await db_session.exec(
            select(CourseEvent).where(CourseEvent.id == course_event_id)
        )
    ).one_or_none()
    if not result:
        raise HTTPException(status_code=404, detail="Course event not found")

    guest_links_before = (
        result.workspace_config is not None and result.workspace_config.guest_links
    )
    result.workspace_config = request.config
    if guest_links_before and not request.config.guest_links:
        await guest_links.revoke_in_activity(db_session, course_event_id)
    await db_session.commit()

    event_row = (
        await db_session.exec(
            select(CourseEvent).where(CourseEvent.id == course_event_id)
        )
    ).one()

    if event_row.workspace_config is None:
        raise HTTPException(
            status_code=500, detail="Failed to update workspace config (None)"
        )

    if event_row.workspace_config != request.config:
        raise HTTPException(
            status_code=500, detail="Failed to update workspace config (mismatch)"
        )

    return event_row.workspace_config


class CourseEventBlock:
    class Request(BaseModel):
        course_event_id: str
        """The activity's encoded id."""
        type: Literal["role", "user"]
        value: str
        """A course role (`student`, `assistant`, `instructor`) for a role
        block; a user's encoded id for a user block."""
        action: Literal["add", "remove"]


@router.post("/course_event/block", operation_id="course_event.block.add")
async def add_course_event_block(
    request: CourseEventBlock.Request,
    db_session: DBSessionDependency,
    user_id: CourseAdminIDDependency,
):
    """Hide an activity from one role in its course, or from one user; or
    lift such a block. Hiding is from the list `/course-event/all` gives.
    422 for a role block that names no course role.

    Nothing makes a block unique: adding one twice stores two, and lifting
    it then fails (500). Lifting one that isn't there does nothing.
    """
    course_event_id = decode_uuid(request.course_event_id)
    await roles.require_event(db_session, user_id, course_event_id)
    if request.type == "role" and request.value not in COURSE_ROLES:
        # A role block matches the role in the activity's course; anything
        # else would block nobody.
        raise HTTPException(
            status_code=422,
            detail=f"A role block names a course role: {', '.join(COURSE_ROLES)}.",
        )
    if request.action == "add":
        if request.type == "role":
            await CourseEventRoleAccessBlock(
                course_event_id=course_event_id, role=request.value
            ).create(db_session)
        else:
            await CourseEventUserAccessBlock(
                course_event_id=course_event_id, user_id=decode_uuid(request.value)
            ).create(db_session)
    else:
        if request.type == "role":
            model = (
                await db_session.exec(
                    select(CourseEventRoleAccessBlock).where(
                        CourseEventRoleAccessBlock.course_event_id == course_event_id,
                        CourseEventRoleAccessBlock.role == request.value,
                    )
                )
            ).one_or_none()
        else:
            model = (
                await db_session.exec(
                    select(CourseEventUserAccessBlock).where(
                        CourseEventUserAccessBlock.course_event_id == course_event_id,
                        CourseEventUserAccessBlock.user_id
                        == decode_uuid(request.value),
                    )
                )
            ).one_or_none()
        if model is not None:
            await model.delete(db_session)


class UpdatableCourseEventDetails(BaseModel):
    """The details that can be updated for a course event."""

    name: str
    description: str
    peer2peer: bool
    """Whether students may join one another's shared workspaces in it
    (`CourseEvent.peer_to_peer`)."""
    release_local: str
    """When students may open it, as a clock in `time_zone` reads it:
    `2027-01-05T09:00`, no offset."""
    time_zone: str
    """The IANA zone `release_local` is read in: `America/New_York`."""


class CourseEventDetails(UpdatableCourseEventDetails):
    """An activity's details as stored."""

    released_at: str
    """The instant it opens to students, ISO 8601 with the offset
    `time_zone` has then (`routes.course_event.Release`)."""


def details_of(course_event: CourseEvent) -> CourseEventDetails:
    """`course_event`'s details, as the update routes answer them."""
    return CourseEventDetails(
        name=course_event.name,
        description=course_event.description,
        peer2peer=course_event.peer_to_peer,
        **release_of(course_event),
    )


@router.get("/course_event/update", operation_id="course_event.update.get")
async def get_course_event_details_to_update(
    course_event_id_str: str,
    db_session: DBSessionDependency,
    user_id: CourseAdminIDDependency,
) -> CourseEventDetails:
    """An activity's name, description, peer-to-peer setting and release,
    to edit. 404 if there is no such activity."""
    course_event_id = decode_uuid(course_event_id_str)
    await roles.require_event(db_session, user_id, course_event_id)
    course_event = (
        await CourseEvent.Get(db_session, lambda cls: cls.id == course_event_id)
    ).one_or_none()

    if not course_event:
        raise HTTPException(status_code=404, detail="Course event not found")

    return details_of(course_event)


class UpdateCourseEvent:
    class Request(UpdatableCourseEventDetails):
        course_event_id: str
        """The activity's encoded id."""


@router.post("/course_event/update", operation_id="course_event.update")
async def update_course_event(
    request: UpdateCourseEvent.Request,
    db_session: DBSessionDependency,
    user_id: CourseAdminIDDependency,
) -> CourseEventDetails:
    """Replace an activity's name, description, peer-to-peer setting and
    release, and answer them as stored. Its slug stays. 404 if there is no
    such activity; 422 for a release that can't be read."""
    course_event_id = decode_uuid(request.course_event_id)
    await roles.require_event(db_session, user_id, course_event_id)
    released_at, time_zone = release_from(request.release_local, request.time_zone)

    course_event = (
        await CourseEvent.Get(db_session, lambda cls: cls.id == course_event_id)
    ).one_or_none()

    if not course_event:
        raise HTTPException(status_code=404, detail="Course event not found")

    course_event.name = request.name
    course_event.description = request.description
    course_event.peer_to_peer = request.peer2peer
    course_event.released_at = released_at
    course_event.time_zone = time_zone
    await db_session.commit()
    await db_session.refresh(course_event)
    return details_of(course_event)


class SetRelease:
    class Request(BaseModel):
        course_event_id: str
        """The activity's encoded id."""
        release_local: str
        """When students may open it, as a clock in `time_zone` reads it:
        `2027-01-05T09:00`, no offset."""
        time_zone: str
        """The IANA zone `release_local` is read in: `America/New_York`."""


@router.post("/course_event/release", operation_id="course_event.release.set")
async def set_course_event_release(
    request: SetRelease.Request,
    db_session: DBSessionDependency,
    user_id: CourseAdminIDDependency,
) -> Release:
    """Set when an activity opens to students, and nothing else about it,
    and answer it as stored. 404 if there is no such activity; 422 for a
    release that can't be read."""
    course_event_id = decode_uuid(request.course_event_id)
    await roles.require_event(db_session, user_id, course_event_id)
    released_at, time_zone = release_from(request.release_local, request.time_zone)
    course_event = (
        await CourseEvent.Get(db_session, lambda cls: cls.id == course_event_id)
    ).one_or_none()
    if not course_event:
        raise HTTPException(status_code=404, detail="Course event not found")
    course_event.released_at = released_at
    course_event.time_zone = time_zone
    await db_session.commit()
    await db_session.refresh(course_event)
    return Release(**release_of(course_event))


@router.get("/release", operation_id="release.preview")
async def preview_release(
    release_local: str, time_zone: str, user_id: CourseAdminIDDependency
) -> Release:
    """The release `release_local` in `time_zone` would store, stored
    nowhere: what the admin panels show under the fields as they are
    filled in, so that the browser does no time-zone arithmetic. 422 as
    the routes that store one would."""
    return Release(**release_fields(*release_from(release_local, time_zone)))


class BatchCourseEventBlock:
    class Request(BaseModel):
        course_event_id: str
        """The activity's encoded id."""
        emails: list[str]
        """Matched exactly. An email with no account is skipped."""
        action: Literal["add", "remove"]


@router.post("/course_event/block/batch", operation_id="course_event.block.batch")
async def batch_course_event_block(
    request: BatchCourseEventBlock.Request,
    db_session: DBSessionDependency,
    user_id: CourseAdminIDDependency,
):
    """Block, or unblock, the users with these emails from an activity.

    Best effort, one user at a time: a failure for one is printed and the
    rest carry on. Adding a block a user already has stores a second, and
    removing then fails for that user, silently. Answers nothing.
    """
    course_event_id = decode_uuid(request.course_event_id)
    await roles.require_event(db_session, user_id, course_event_id)

    ids = (
        await db_session.exec(
            select(User.id).where(col(User.email).in_(request.emails))
        )
    ).all()

    if request.action == "add":
        for id in ids:
            try:
                await CourseEventUserAccessBlock(
                    course_event_id=course_event_id,
                    user_id=id,
                ).create(db_session)
            except Exception as e:
                print(e)
    else:
        for id in ids:
            try:
                model = (
                    await db_session.exec(
                        select(CourseEventUserAccessBlock).where(
                            CourseEventUserAccessBlock.course_event_id
                            == course_event_id,
                            CourseEventUserAccessBlock.user_id == id,
                        )
                    )
                ).one_or_none()
                if model is not None:
                    await model.delete(db_session)
            except Exception as e:
                print(e)


@router.get("/course_event/slug", operation_id="course_event.slug.get")
async def get_course_event_slug(
    course_event_id: str,
    db_session: DBSessionDependency,
    user_id: CourseAdminIDDependency,
):
    """An activity's slug, or null if it has none."""
    event_id = decode_uuid(course_event_id)
    await roles.require_event(db_session, user_id, event_id)
    course_event_slug = (
        await CourseEventSlug.Get(
            db_session, lambda cls: cls.course_event_id == event_id
        )
    ).one_or_none()
    return course_event_slug.slug if course_event_slug is not None else None


@router.post("/course_event/slug", operation_id="course_event.slug.set")
async def set_course_event_slug(
    course_event_id: str,
    slug: str,
    db_session: DBSessionDependency,
    user_id: CourseAdminIDDependency,
):
    """Give an activity this slug, replacing any it had. Links made with the
    old slug stop working. 400 if any activity already has it, this one
    included. Answers `{"status": "ok"}`."""
    await roles.require_event(db_session, user_id, decode_uuid(course_event_id))
    same_slug = (
        await CourseEventSlug.Get(db_session, lambda cls: cls.slug == slug)
    ).one_or_none()

    if same_slug is not None:
        raise HTTPException(status_code=400, detail="Slug is already taken")

    event_id = decode_uuid(course_event_id)

    existing = (
        await CourseEventSlug.Get(
            db_session, lambda cls: cls.course_event_id == event_id
        )
    ).one_or_none()

    if existing is None:
        await CourseEventSlug(course_event_id=event_id, slug=slug).create(db_session)
    else:
        existing.slug = slug
        await db_session.commit()

    return {"status": "ok"}
