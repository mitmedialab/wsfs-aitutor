"""Administering activities: making, copying and changing
them, their settings, slugs, associations and access blocks.

Every route here answers a platform admin, or the staff of the activity's
course (`routes.roles.require_course` / `require_activity`), and 403s anybody
else. Ids are encoded (`utils.base58`).

RELEASES ARE SET AS A WALL CLOCK READS THEM. A route that sets when an
activity opens to students takes `release_local` (`2027-01-05T09:00`, no
offset) and `time_zone` (`America/New_York`), and the server works out the
instant (`utils.time.wall_clock_to_instant`, which also says what happens
to a time the clocks skip or repeat). The browser does no time-zone
arithmetic. An unknown zone, or a time that isn't one, is a 422 that says
what was wrong. Answers carry the stored release as `routes.activity.Release`.

SETTINGS ARE A FILE. What these routes set of an activity's settings (its
name, release, slug, peer-to-peer, guest links, starter files, layout,
tutor) they set by writing its `/activity/settings.json`
(`routes.settings_files.edit`), which takes effect before they answer. A
change the file would refuse (a name another activity in the course has, a
link name another activity has) is a 422 whose detail is the problems,
each at its JSON pointer in the file.
"""

from database.models.course import Course, with_models
from database.models.course_enrollment import COURSE_ROLES
from database.models.user import User
from database.models.course_activity import (
    ONE_NAME_PER_COURSE,
    CourseActivity,
    ActivityRoleAccessBlock,
    ActivityUserAccessBlock,
    WorkspaceConfig,
    ActivitySlug,
)
from database.models.relationships import ActivityAssociation
from database.sqlmodel_utils.locks import one_at_a_time, violated
from routes.admin.auth import admin_prefix
from routes.activity import (
    ActivityEntry,
    Release,
    activity_to_entry,
    release_fields,
    release_of,
)
from llms.tutor.deployed import TUTOR
from routes import filesystems, roles, settings_files
from routes.tutor_settings import require_offered, tutor_settings
from llms.tutor.briefing import teaching
from database.models.workspace import Workspace
from uuid import UUID
from routes.dependencies import DBSessionDependency, CourseAdminIDDependency
from utils.base58 import encode_uuid, decode_uuid
from utils.time import now, wall_clock_to_instant, zone_named
from wsfs.backend import get_backend
from wsfs.main import clone, place

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
from sqlalchemy.exc import IntegrityError
from sqlmodel import select, col
from sqlmodel.ext.asyncio.session import AsyncSession
from slugify import slugify


from datetime import datetime
from typing import Any, Literal, List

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


async def namesake(db: AsyncSession, course_id: UUID, name: str) -> CourseActivity | None:
    """The course's activity of this name, if it has one. Names compare
    exactly as written, as the database's rule does (`ONE_NAME_PER_COURSE`)."""
    return (
        await CourseActivity.Get(
            db,
            lambda cls: cls.course_id == course_id,
            lambda cls: cls.name == name,
        )
    ).one_or_none()


async def made(db: AsyncSession, activity: CourseActivity) -> bool:
    """Insert and commit `activity`; False, with nothing made, if another
    activity in its course took its name first.

    The caller has looked for a namesake under the name's lock, so this is
    the rare race with a write that takes no such lock: a settings file
    renaming another activity, say. The database refuses the second
    (`ONE_NAME_PER_COURSE`), and the caller answers as if its own look had
    found the first."""
    db.add(activity)
    try:
        await db.commit()
    except IntegrityError as error:
        await db.rollback()
        if violated(error) != ONE_NAME_PER_COURSE:
            raise
        return False
    await db.refresh(activity)
    return True


class CreateActivity:
    class Request(BaseModel):
        course_id: str
        """The course's encoded id."""
        name: str
        """Unique within the course."""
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


async def assign_slug(db: DBSessionDependency, activity: CourseActivity) -> str:
    """Give a new activity the slug of its name, or the first of
    `<slug>-1`, `<slug>-2`, ... that no other event has.

    ONE AT A TIME PER NAME. Two activities named alike (in two courses, say)
    made at once would both find the same slug free, and the second's would
    clash with the first's on the slugs' unique index -- and be dropped
    without a word, while this answered the slug it never got. So the slug
    is chosen under a lock on its base, held until it is committed."""
    base_slug = slugify(activity.name, lowercase=True)
    await one_at_a_time(db, "activity-slug", base_slug)

    existing_slugs = set(
        (
            await db.exec(
                select(ActivitySlug.slug).where(
                    col(ActivitySlug.slug).like(f"{base_slug}%")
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

    slug_row = await ActivitySlug.Try_Create(
        db, ActivitySlug(activity_id=activity.id, slug=candidate)
    )
    if slug_row is None:
        raise HTTPException(status_code=500, detail=f"The slug {candidate!r} could not be given.")
    return candidate


@router.get("/for_course", operation_id="activities.for_course")
async def get_activities_for_course(
    course_id_str: str, db_session: DBSessionDependency, user_id: CourseAdminIDDependency
) -> List[ActivityEntry]:
    """A course's activities, every one marked available, whatever its
    release."""
    course_id = decode_uuid(course_id_str)
    await roles.require_course(db_session, user_id, course_id)
    current = now()

    query = select(CourseActivity).where(CourseActivity.course_id == course_id)
    activities = (await db_session.exec(query)).all()

    return [activity_to_entry(event, False, current) for event in activities]


@router.post("/activity/create", operation_id="activity.create")
async def create_activity(
    request: CreateActivity.Request,
    db: DBSessionDependency,
    user_id: CourseAdminIDDependency,
) -> CreateActivity.Response:
    """A new activity in a course, released when `release_local` says, with
    a slug made from its name (see `assign_slug`). 422 for a release that
    can't be read (see the top of this module). A name the course has
    already is answered as `error_on_duplicate` says, even when another
    write took it a moment before (`made`)."""
    course_id = decode_uuid(request.course_id)
    await roles.require_course(db, user_id, course_id)
    released_at, time_zone = release_from(request.release_local, request.time_zone)
    # Two of the same name at once would both find none: one at a time, until
    # the activity is committed.
    await one_at_a_time(db, "activity-name", course_id, request.name)
    existing = await namesake(db, course_id, request.name)

    if existing is None:
        activity = CourseActivity(
            course_id=course_id,
            name=request.name,
            chat_endpoint=request.chat_endpoint,
            released_at=released_at,
            time_zone=time_zone,
        )
        if await made(db, activity):
            slug = await assign_slug(db, activity)
            await settings_files.ensure("activity", activity.id, user_id)
            return CreateActivity.Response(
                id=encode_uuid(activity.id), slug=slug, **release_of(activity)
            )
        existing = await namesake(db, course_id, request.name)

    if existing is not None and not request.error_on_duplicate:
        maybe_slug = (
            await db.exec(
                select(ActivitySlug.slug).where(ActivitySlug.activity_id == existing.id)
            )
        ).one_or_none()
        return CreateActivity.Response(
            id=encode_uuid(existing.id), slug=maybe_slug, **release_of(existing)
        )
    raise HTTPException(status_code=409, detail="Activity already exists")


NAME_TAKEN = "That course already has an activity of that name"
"""The 409 for copying an activity under a name the course has."""


class CloneActivity:
    class Request(BaseModel):
        activity_id: str
        """The activity to copy."""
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
        """How many starter files (or folders) the copy's settings name."""


@router.post("/activity/clone", operation_id="activity.clone")
async def clone_activity(
    request: CloneActivity.Request,
    db: DBSessionDependency,
    user_id: CourseAdminIDDependency,
) -> CloneActivity.Response:
    """A new activity with a copy of the original's files (`/activity`,
    starter files and instructions included), the original's settings as
    they are in effect, and a name, release and slug of its own. Students'
    work, access blocks and associations stay with the original: they belong
    to the people and the activities of its own run.

    Course staff may copy an activity of a course they staff into a course
    they staff (the same one, or another); a platform admin, any into any."""
    name = request.name.strip()
    if not name:
        raise HTTPException(status_code=422, detail="The copy needs a name")

    await roles.require_activity(db, user_id, decode_uuid(request.activity_id))
    # Its files hold its settings, and any old starter files, before they
    # are copied.
    source_files = await settings_files.ensure("activity", decode_uuid(request.activity_id), user_id)
    db.expire_all()
    source = (
        await CourseActivity.Get(
            db, lambda cls: cls.id == decode_uuid(request.activity_id)
        )
    ).one_or_none()
    if source is None:
        raise HTTPException(status_code=404, detail="Activity not found")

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

    await one_at_a_time(db, "activity-name", course_id, name)
    if await namesake(db, course_id, name) is not None:
        raise HTTPException(status_code=409, detail=NAME_TAKEN)

    config = (
        None
        if source.workspace_config is None
        else WorkspaceConfig(**source.workspace_config.model_dump())
    )

    copy = CourseActivity(
        course_id=course_id,
        name=name,
        chat_endpoint=source.chat_endpoint,
        peer_to_peer=source.peer_to_peer,
        workspace_config=config,
        released_at=released_at,
        time_zone=time_zone,
    )
    if not await made(db, copy):
        raise HTTPException(status_code=409, detail=NAME_TAKEN)

    slug = await assign_slug(db, copy)
    copy_files = await filesystems.made(db, "activity", activity_id=copy.id)
    await clone(source=source_files, target=copy_files, user=user_id, warm=False)
    # The copied settings file names the original; the copy's says what its
    # row holds now: the original's settings in effect, its own name,
    # release and slug.
    await place(
        workspace=copy_files,
        files={settings_files.SETTINGS: settings_files.text_of(await settings_files.activity_settings_now(db, copy))},
        user=user_id,
        warm=False,
    )
    await get_backend().watcher.check(copy_files)

    return CloneActivity.Response(
        id=encode_uuid(copy.id),
        slug=slug,
        starter_files=len(config.starter_files) if config is not None else 0,
        **release_of(copy),
    )


class AssociateActivity:
    class Request(BaseModel):
        support: str
        """The encoded id of the activity whose work is shown."""
        target: str
        """The encoded id of the activity it is shown beside."""

    class Response(BaseModel):
        id: str
        """The association's encoded id."""


@router.post("/activity/associate", operation_id="activity.associate")
async def associate_activity(
    request: AssociateActivity.Request,
    db: DBSessionDependency,
    user_id: CourseAdminIDDependency,
):
    """Show one activity's work beside another's. Associating twice is
    harmless. The caller must administer both activities' courses.
    Answers `AssociateActivity.Response`."""
    supporting_course_id = decode_uuid(request.support)
    activity_id = decode_uuid(request.target)
    # Both ends: an association shows one activity's work beside the other's.
    await roles.require_activity(db, user_id, activity_id)
    await roles.require_activity(db, user_id, supporting_course_id)
    association = await ActivityAssociation(
        supporting_activity_id=supporting_course_id, activity_id=activity_id
    ).get_or_create(
        db,
        lambda cls: cls.supporting_activity_id == supporting_course_id,
        lambda cls: cls.activity_id == activity_id,
    )
    return AssociateActivity.Response(id=encode_uuid(association.id))


class GetActivityAssociations:
    class Response(BaseModel):
        class Entry(BaseModel):
            name: str
            """The supporting activity's name."""
            activity_id: str
            """The supporting activity's encoded id."""

        associations: list[Entry]


@router.get("/activity/associations", operation_id="activity.associations")
async def get_associations(
    activity_id_str: str, db: DBSessionDependency, user_id: CourseAdminIDDependency
):
    """The activities whose work is shown beside this one's. Answers
    `GetActivityAssociations.Response`."""
    activity_id = decode_uuid(activity_id_str)
    await roles.require_activity(db, user_id, activity_id)
    associations = await ActivityAssociation.Get_Associations(db, activity_id)
    return GetActivityAssociations.Response(
        associations=[
            GetActivityAssociations.Response.Entry(
                name=association.name, activity_id=encode_uuid(association.id)
            )
            for association in associations
        ]
    )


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
        "Settings for every student's workspace in this activity, as the activity's "
        "settings.json holds them. The tutor's settings here hold over the course's "
        "(the course's settings.json)."
    )
    return schema


@router.get("/workspace/config", operation_id="workspace.config.get")
async def get_workspace_config(
    activity_id: str,
    db_session: DBSessionDependency,
    user_id: CourseAdminIDDependency,
) -> WorkspaceConfig:
    """An activity's settings, or the defaults when none are set."""
    await roles.require_activity(db_session, user_id, decode_uuid(activity_id))
    config = await CourseActivity.Get_Config(db_session, decode_uuid(activity_id))
    return (
        WorkspaceConfig(**config.model_dump())
        if config is not None
        else WorkspaceConfig()
    )


class SetConfigRequest(BaseModel):
    activity_id: str
    """The activity's encoded id."""
    config: WorkspaceConfig
    """The whole of the new settings: a field left out takes its default."""


@router.post("/workspace/config", operation_id="workspace.config.set")
async def set_workspace_config(
    request: SetConfigRequest,
    db_session: DBSessionDependency,
    user_id: CourseAdminIDDependency,
) -> WorkspaceConfig:
    """Replace an activity's workspace settings, by writing them into its
    settings file, and answer them as stored. 404 if there is no such
    activity; 422 for a model the server doesn't offer, or a change the
    file refuses (see the top of this module).

    Turning `guest_links` off revokes every guest link in the activity, in
    the same transaction as the rest, so turning it on again later brings
    none of them back (`routes/workspace/guest_links.revoke_in_activity`)."""
    activity_id = decode_uuid(request.activity_id)
    await roles.require_activity(db_session, user_id, activity_id)
    require_offered(request.config.tutor)
    config = request.config

    def change(data: dict[str, Any]) -> None:
        data["guest_links"] = config.guest_links
        data["starter_files"] = list(config.starter_files)
        data["layout"] = config.layout
        data["layout_file"] = config.layout_file
        data["tutor"] = {
            "answers": config.tutor_enabled,
            **config.tutor.model_dump(mode="json", exclude_defaults=True),
        }

    await settings_files.edit("activity", activity_id, user_id, change)
    db_session.expire_all()
    stored = await CourseActivity.Get_Config(db_session, activity_id)
    return WorkspaceConfig(**stored.model_dump()) if stored is not None else WorkspaceConfig()


class PreviewInstructions:
    class Request(BaseModel):
        activity_id: str | None = None
        """An activity's encoded id: its course's files and its own are read."""
        course_id: str | None = None
        """Or a course's: its own files only."""
        instructions: list[str] | None = None
        """The list to preview, as a settings file would say it (the editor's
        draft, say); left out, the list in effect."""

    class Response(BaseModel):
        class Taught(BaseModel):
            path: str | None
            """The file, as the list names it; null for the default the
            tutor is taught by when nothing from the course's files is."""
            text: str
            """What the tutor is told, heading and all."""

        parts: list[Taught]
        characters: int
        """How long it all is, as the tutor is told it."""
        skipped: list[str]
        """What the list names that the tutor is not told: a file that isn't
        there or says nothing, or a path outside /course/ and /activity/."""


@router.post("/tutor/instructions/preview", operation_id="tutor.instructions.preview")
async def preview_instructions(
    request: PreviewInstructions.Request,
    db: DBSessionDependency,
    user_id: CourseAdminIDDependency,
) -> PreviewInstructions.Response:
    """How the tutor is told to teach in an activity (or across a course,
    where no activity says otherwise): what `llms/tutor/briefing.teaching`
    makes of the list, for the settings editor to show beside it. 422 unless
    exactly one of `activity_id` and `course_id` is given; 404 for an
    activity there isn't."""
    if (request.activity_id is None) == (request.course_id is None):
        raise HTTPException(status_code=422, detail="An activity or a course, one of the two.")
    activity_id: UUID | None = None
    if request.activity_id is not None:
        activity_id = decode_uuid(request.activity_id)
        await roles.require_activity(db, user_id, activity_id)
        activity = await db.get(CourseActivity, activity_id)
        if activity is None:
            raise HTTPException(status_code=404, detail="Activity not found")
        course_id = activity.course_id
        probe = Workspace(kind="activity", name="", activity_id=activity_id)
    else:
        assert request.course_id is not None
        course_id = decode_uuid(request.course_id)
        await roles.require_course(db, user_id, course_id)
        probe = Workspace(kind="course", name="", course_id=course_id)
    paths = request.instructions
    if paths is None:
        paths = list((await tutor_settings(db, probe)).instructions)
    taught = await teaching(get_backend(), paths, course_id, activity_id, user_id)
    told = {part.path for part in taught}
    return PreviewInstructions.Response(
        parts=[PreviewInstructions.Response.Taught(path=part.path, text=part.text) for part in taught],
        characters=sum(len(part.text) for part in taught),
        skipped=[path for path in paths if path not in told],
    )


class ActivityBlock:
    class Request(BaseModel):
        activity_id: str
        """The activity's encoded id."""
        type: Literal["role", "user"]
        value: str
        """A course role (`student`, `assistant`, `instructor`) for a role
        block; a user's encoded id for a user block."""
        action: Literal["add", "remove"]


@router.post("/activity/block", operation_id="activity.block.add")
async def add_activity_block(
    request: ActivityBlock.Request,
    db_session: DBSessionDependency,
    user_id: CourseAdminIDDependency,
):
    """Hide an activity from one role in its course, or from one user; or
    lift such a block. Hiding is from the list `/activity/all` gives.
    422 for a role block that names no course role.

    Nothing makes a block unique: adding one twice stores two, and lifting
    it then fails (500). Lifting one that isn't there does nothing.
    """
    activity_id = decode_uuid(request.activity_id)
    await roles.require_activity(db_session, user_id, activity_id)
    if request.type == "role" and request.value not in COURSE_ROLES:
        # A role block matches the role in the activity's course; anything
        # else would block nobody.
        raise HTTPException(
            status_code=422,
            detail=f"A role block names a course role: {', '.join(COURSE_ROLES)}.",
        )
    if request.action == "add":
        if request.type == "role":
            await ActivityRoleAccessBlock(
                activity_id=activity_id, role=request.value
            ).create(db_session)
        else:
            await ActivityUserAccessBlock(
                activity_id=activity_id, user_id=decode_uuid(request.value)
            ).create(db_session)
    else:
        if request.type == "role":
            model = (
                await db_session.exec(
                    select(ActivityRoleAccessBlock).where(
                        ActivityRoleAccessBlock.activity_id == activity_id,
                        ActivityRoleAccessBlock.role == request.value,
                    )
                )
            ).one_or_none()
        else:
            model = (
                await db_session.exec(
                    select(ActivityUserAccessBlock).where(
                        ActivityUserAccessBlock.activity_id == activity_id,
                        ActivityUserAccessBlock.user_id
                        == decode_uuid(request.value),
                    )
                )
            ).one_or_none()
        if model is not None:
            await model.delete(db_session)


class UpdatableActivityDetails(BaseModel):
    """The details that can be updated for an activity."""

    name: str
    peer2peer: bool
    """Whether students may join one another's shared workspaces in it
    (`CourseActivity.peer_to_peer`)."""
    release_local: str
    """When students may open it, as a clock in `time_zone` reads it:
    `2027-01-05T09:00`, no offset."""
    time_zone: str
    """The IANA zone `release_local` is read in: `America/New_York`."""


class ActivityDetails(UpdatableActivityDetails):
    """An activity's details as stored."""

    released_at: str
    """The instant it opens to students, ISO 8601 with the offset
    `time_zone` has then (`routes.activity.Release`)."""


def details_of(activity: CourseActivity) -> ActivityDetails:
    """`activity`'s details, as the update routes answer them."""
    return ActivityDetails(
        name=activity.name,
        peer2peer=activity.peer_to_peer,
        **release_of(activity),
    )


@router.get("/activity/update", operation_id="activity.update.get")
async def get_activity_details_to_update(
    activity_id_str: str,
    db_session: DBSessionDependency,
    user_id: CourseAdminIDDependency,
) -> ActivityDetails:
    """An activity's name, peer-to-peer setting and release, to edit. 404 if
    there is no such activity."""
    activity_id = decode_uuid(activity_id_str)
    await roles.require_activity(db_session, user_id, activity_id)
    activity = (
        await CourseActivity.Get(db_session, lambda cls: cls.id == activity_id)
    ).one_or_none()

    if not activity:
        raise HTTPException(status_code=404, detail="Activity not found")

    return details_of(activity)


class UpdateActivity:
    class Request(UpdatableActivityDetails):
        activity_id: str
        """The activity's encoded id."""


@router.post("/activity/update", operation_id="activity.update")
async def update_activity(
    request: UpdateActivity.Request,
    db_session: DBSessionDependency,
    user_id: CourseAdminIDDependency,
) -> ActivityDetails:
    """Replace an activity's name, peer-to-peer setting and release, by
    writing them into its settings file, and answer them as stored. Its slug
    stays. 404 if there is no such activity; 422 for a release that can't be
    read, or a name another activity in the course has."""
    activity_id = decode_uuid(request.activity_id)
    await roles.require_activity(db_session, user_id, activity_id)
    _, time_zone = release_from(request.release_local, request.time_zone)

    def change(data: dict[str, Any]) -> None:
        data["name"] = request.name
        data["peer_to_peer"] = request.peer2peer
        data["release"] = request.release_local
        data["time_zone"] = time_zone

    await settings_files.edit("activity", activity_id, user_id, change)
    db_session.expire_all()
    activity = await db_session.get(CourseActivity, activity_id)
    if not activity:
        raise HTTPException(status_code=404, detail="Activity not found")
    return details_of(activity)


class SetRelease:
    class Request(BaseModel):
        activity_id: str
        """The activity's encoded id."""
        release_local: str
        """When students may open it, as a clock in `time_zone` reads it:
        `2027-01-05T09:00`, no offset."""
        time_zone: str
        """The IANA zone `release_local` is read in: `America/New_York`."""


@router.post("/activity/release", operation_id="activity.release.set")
async def set_activity_release(
    request: SetRelease.Request,
    db_session: DBSessionDependency,
    user_id: CourseAdminIDDependency,
) -> Release:
    """Set when an activity opens to students, and nothing else about it,
    by writing it into its settings file, and answer it as stored. 404 if
    there is no such activity; 422 for a release that can't be read."""
    activity_id = decode_uuid(request.activity_id)
    await roles.require_activity(db_session, user_id, activity_id)
    _, time_zone = release_from(request.release_local, request.time_zone)

    def change(data: dict[str, Any]) -> None:
        data["release"] = request.release_local
        data["time_zone"] = time_zone

    await settings_files.edit("activity", activity_id, user_id, change)
    db_session.expire_all()
    activity = await db_session.get(CourseActivity, activity_id)
    if not activity:
        raise HTTPException(status_code=404, detail="Activity not found")
    return Release(**release_of(activity))


@router.get("/release", operation_id="release.preview")
async def preview_release(
    release_local: str, time_zone: str, user_id: CourseAdminIDDependency
) -> Release:
    """The release `release_local` in `time_zone` would store, stored
    nowhere: what the admin panels show under the fields as they are
    filled in, so that the browser does no time-zone arithmetic. 422 as
    the routes that store one would."""
    return Release(**release_fields(*release_from(release_local, time_zone)))


class BatchActivityBlock:
    class Request(BaseModel):
        activity_id: str
        """The activity's encoded id."""
        emails: list[str]
        """Matched exactly. An email with no account is skipped."""
        action: Literal["add", "remove"]


@router.post("/activity/block/batch", operation_id="activity.block.batch")
async def batch_activity_block(
    request: BatchActivityBlock.Request,
    db_session: DBSessionDependency,
    user_id: CourseAdminIDDependency,
):
    """Block, or unblock, the users with these emails from an activity.

    Best effort, one user at a time: a failure for one is printed and the
    rest carry on. Adding a block a user already has stores a second, and
    removing then fails for that user, silently. Answers nothing.
    """
    activity_id = decode_uuid(request.activity_id)
    await roles.require_activity(db_session, user_id, activity_id)

    ids = (
        await db_session.exec(
            select(User.id).where(col(User.email).in_(request.emails))
        )
    ).all()

    if request.action == "add":
        for id in ids:
            try:
                await ActivityUserAccessBlock(
                    activity_id=activity_id,
                    user_id=id,
                ).create(db_session)
            except Exception as e:
                print(e)
    else:
        for id in ids:
            try:
                model = (
                    await db_session.exec(
                        select(ActivityUserAccessBlock).where(
                            ActivityUserAccessBlock.activity_id
                            == activity_id,
                            ActivityUserAccessBlock.user_id == id,
                        )
                    )
                ).one_or_none()
                if model is not None:
                    await model.delete(db_session)
            except Exception as e:
                print(e)


@router.get("/activity/slug", operation_id="activity.slug.get")
async def get_activity_slug(
    activity_id: str,
    db_session: DBSessionDependency,
    user_id: CourseAdminIDDependency,
):
    """An activity's slug, or null if it has none."""
    event_id = decode_uuid(activity_id)
    await roles.require_activity(db_session, user_id, event_id)
    activity_slug = (
        await ActivitySlug.Get(
            db_session, lambda cls: cls.activity_id == event_id
        )
    ).one_or_none()
    return activity_slug.slug if activity_slug is not None else None


@router.post("/activity/slug", operation_id="activity.slug.set")
async def set_activity_slug(
    activity_id: str,
    slug: str,
    db_session: DBSessionDependency,
    user_id: CourseAdminIDDependency,
):
    """Give an activity this slug, replacing any it had, by writing it into
    its settings file. Links made with the old slug stop working. 400 if any
    activity already has it, this one included; 422 for one that isn't
    lowercase letters, digits and dashes. Answers `{"status": "ok"}`."""
    event_id = decode_uuid(activity_id)
    await roles.require_activity(db_session, user_id, event_id)
    same_slug = (
        await ActivitySlug.Get(db_session, lambda cls: cls.slug == slug)
    ).one_or_none()

    if same_slug is not None:
        raise HTTPException(status_code=400, detail="Slug is already taken")

    def change(data: dict[str, Any]) -> None:
        data["slug"] = slug

    await settings_files.edit("activity", event_id, user_id, change)
    return {"status": "ok"}
