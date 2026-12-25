"""A course's and an activity's settings, as files: `/course/settings.json`
and `/activity/settings.json`.

THE FILE IS WHERE THEY ARE SET. Staff edit it like any other file (the app
draws it as a form from its JSON Schema), and each version that is current once
it stops changing is projected into the database (`wsfs/watch.py`), which keeps
a copy so no request reads the file. One direction only: file to database. What
sets a setting any other way (the admin routes, making or copying an activity)
writes the file (`edit`), and the file's version is what takes effect.

ALL OR NOTHING PER VERSION. A version is checked whole before anything is
changed: the JSON, the schema, and what only the database can say (a name
another activity in the course has, a slug any activity has, a model the
server doesn't offer). Any of those, and nothing of that version takes
effect: the version before stays, and the problems are kept beside the file
for the editor to show, each at its JSON pointer. A name or link name another
write takes between the check and this version's write is refused by the
database, and is the same problem (`UNIQUENESS_PROBLEMS`). A path the settings name that
isn't there yet (an instruction file, a starter file, what is shown above
one, the file a layout shows) is a note: it is skipped until it is there, and
the rest takes effect.

PEOPLE ARE NOT HERE. Enrollments, blocks, LTI and who is a platform admin
are about people, and stay in the admin page's panels.

THE FIRST FILE. Making a course or an activity writes its file (`ensure`,
from its row). One made before settings were files gets its file at the next
start (`write_first_settings_files`), or sooner, when anything sets it.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Callable, Mapping
from typing import Any, Literal
from uuid import UUID

from fastapi import HTTPException, status
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import case
from sqlalchemy.exc import IntegrityError
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.models.course import Course, TutorConfig, with_models
from database.models.course_activity import (
    ONE_NAME_PER_COURSE,
    ActivitySlug,
    CourseActivity,
    StarterFileSetting,
    WorkspaceConfig,
)
from database.models.course_enrollment import CourseEnrollment
from database.models.user import User
from database.models.workspace import Workspace
from database.root import db
from database.sqlmodel_utils.locks import find_violated_constraint
from routes import filesystems
from routes import tutor_settings
from routes.activity import release_of
from routes.workspace import guest_links
from routes.workspace.starter_files import in_activity
from utils.time import wall_clock_to_instant, find_zone
from wsfs import place as placing
from wsfs.backend import get_backend
from wsfs.main import place
from wsfs.models import WatchedFile
from wsfs.tree import Node
from wsfs.watch import Problem, Watch

_log = logging.getLogger(__name__)

SETTINGS = "settings.json"
"""The settings file's name, at the root of the course's files and of each
activity's."""

SLUG = r"^[a-z0-9]+(?:-[a-z0-9]+)*$"

ROOTS = ("/course/", "/activity/")
"""Where a path in the settings may point: the course's files or the
activity's."""


# -- what the files say ---------------------------------------------------------


class ActivityTutor(TutorConfig):
    """The tutor's settings in an activity's file: the course's switches,
    and whether it answers here at all."""

    answers: bool = Field(
        default=True,
        title="The tutor answers",
        description="Off, a question to the tutor gets a short refusal instead: for an exam, say.",
    )


class ActivitySettings(BaseModel):
    """`/activity/settings.json`."""

    model_config = ConfigDict(
        extra="forbid",
        title="Activity settings",
        # For the staff who read the form, not the docstring.
        json_schema_extra={
            "description": "What students see in this activity, and how the tutor behaves here. "
            "A change takes effect once it is saved and checked."
        },
    )

    name: str = Field(min_length=1, title="Name", description="Unique within the course.")
    slug: str = Field(
        pattern=SLUG,
        title="Link name",
        description=(
            "What the activity's link opens it by: /app/?activity=<link name>. Lowercase "
            "letters, digits and dashes, and no other activity in any course may have it."
        ),
    )
    release: str = Field(
        title="Opens to students",
        description="As a clock in the time zone below reads it: 2027-01-05T09:00. Staff may open it any time.",
    )
    time_zone: str = Field(
        default="UTC", title="Time zone", description="An IANA time zone: America/New_York."
    )
    peer_to_peer: bool = Field(
        default=False,
        title="Peer-to-peer",
        description="Students may share their work with classmates, who may join it.",
    )
    guest_links: bool = Field(
        default=False,
        title="Guest links",
        description=(
            "The owner of each workspace may make a link that lets anybody into that one "
            "workspace, account or not. Turning this off ends every guest link in the activity."
        ),
    )
    starter_files: list[StarterFileSetting] = Field(
        default_factory=list,
        title="Starter files",
        description=(
            "Files in this activity's files each student's work is given once, at the same "
            "path: /activity/main.py, or a folder and all of it: /activity/data/. Each may "
            "have a markdown file shown above it."
        ),
    )
    layout: Literal["full", "file_and_chat", "chat"] = Field(
        default="full",
        title="Layout",
        description=(
            "What a student sees. full: their files and editors, with the tutor beside them. "
            "file_and_chat: one starter file with the tutor beside it, and the tutor may "
            "change only that file. chat: the tutor alone."
        ),
    )
    layout_file: str | None = Field(
        default=None,
        title="The file shown",
        description="For file_and_chat: which starter file, as /activity/main.py.",
    )
    tutor: ActivityTutor = Field(
        default_factory=ActivityTutor,
        title="Tutor",
        description="How the tutor behaves here. A setting left unset is the course's.",
    )


class CourseSettings(BaseModel):
    """`/course/settings.json`."""

    model_config = ConfigDict(
        extra="forbid",
        title="Course settings",
        json_schema_extra={
            "description": "The course's name, and how the tutor behaves across it. "
            "A change takes effect once it is saved and checked."
        },
    )

    name: str = Field(min_length=1, title="Name", description="No other course may have it.")
    tutor: TutorConfig = Field(
        default_factory=TutorConfig,
        title="Tutor",
        description="How the tutor behaves across the course. An activity's settings hold over these.",
    )


def _with_models(schema: dict[str, Any]) -> dict[str, Any]:
    offered_models = list(tutor_settings.TUTOR.offered_models)
    for name in ("TutorConfig", "ActivityTutor"):
        if name in schema.get("$defs", {}):
            with_models({"$defs": {"TutorConfig": schema["$defs"][name]}}, offered_models)
    return schema


def activity_schema() -> dict[str, Any]:
    """`ActivitySettings`'s JSON Schema, with the models this server offers."""
    return _with_models(ActivitySettings.model_json_schema())


def course_schema() -> dict[str, Any]:
    """`CourseSettings`'s JSON Schema, with the models this server offers."""
    return _with_models(CourseSettings.model_json_schema())


def text_of(settings: BaseModel) -> str:
    """A settings file's text: every setting, defaults included, so the file
    shows what there is to set."""
    return json.dumps(settings.model_dump(mode="json"), indent=2, ensure_ascii=False) + "\n"


# -- reading a version ------------------------------------------------------------


def pointer(location: tuple[int | str, ...]) -> str:
    """A pydantic error's location as a JSON pointer (RFC 6901)."""
    return "".join("/" + str(part).replace("~", "~0").replace("/", "~1") for part in location)


def _describe_error(error: Mapping[str, Any]) -> str:
    kind = error.get("type")
    if kind == "missing":
        return "Required."
    if kind == "extra_forbidden":
        return "Not a setting here."
    if kind == "string_pattern_mismatch":
        return "Lowercase letters, digits and dashes only, as in week-1-lab."
    return str(error.get("msg", "Not allowed here."))


def parse_settings[T: BaseModel](model: type[T], text: str | None) -> tuple[T | None, list[Problem]]:
    """The settings a version says, or what keeps it from saying any."""
    if text is None:
        return None, [Problem(where="", what=f"There's no {SETTINGS} here.")]
    try:
        data = json.loads(text)
    except json.JSONDecodeError as error:
        return None, [
            Problem(
                where="",
                what=f"This isn't JSON: {error.msg}, at line {error.lineno}, column {error.colno}.",
            )
        ]
    if not isinstance(data, dict):
        return None, [Problem(where="", what="Settings are a JSON object: { ... }.")]
    try:
        return model.model_validate(data), []
    except ValidationError as invalid:
        return None, [Problem(where=pointer(e["loc"]), what=_describe_error(e)) for e in invalid.errors()]


async def _paths(session: AsyncSession, workspace_id: UUID | None) -> dict[placing.Segments, Node]:
    if workspace_id is None:
        return {}
    return placing.held_paths(await get_backend().schema.tree.nodes(session, workspace_id))


def _segments(path: str) -> placing.Segments | None:
    try:
        return placing.segments(path)
    except placing.Unusable:
        return None


def _instruction_problems(
    instructions: list[str] | None,
    at: str,
    held_nodes: Mapping[str, dict[placing.Segments, Node] | None],
) -> list[Problem]:
    """Each path must be in the course's files or the activity's. One that
    isn't there yet is a note; `held_nodes` says what each root holds, or None
    where that can't be known (an activity's files, from the course's
    settings)."""
    problems: list[Problem] = []
    for index, path in enumerate(instructions or []):
        where = f"{at}/{index}"
        root = next((root for root in ROOTS if path.startswith(root)), None)
        rest = None if root is None else _segments(path[len(root) :])
        if root is None or rest is None:
            problems.append(
                Problem(where=where, what="A file in /course/ or /activity/, as /course/TUTOR.md.")
            )
            continue
        files = held_nodes.get(root)
        if files is not None and (rest not in files or files[rest].is_folder):
            problems.append(
                Problem(where=where, what=f"{path} isn't there yet: skipped until it is.", blocks=False)
            )
    return problems


def _model_problems(tutor: TutorConfig, at: str) -> list[Problem]:
    offered_models = tutor_settings.TUTOR.offered_models
    if tutor.model is not None and tutor.model not in offered_models:
        return [
            Problem(where=f"{at}/model", what=f"This server doesn't offer {tutor.model}. Offered: {', '.join(offered_models)}.")
        ]
    return []


# -- making it so ------------------------------------------------------------------


async def _namesake(session: AsyncSession, activity: CourseActivity, name: str) -> UUID | None:
    """Another activity in `activity`'s course with this name, compared
    exactly as written, as the database compares them (`ONE_NAME_PER_COURSE`)."""
    return (
        await session.exec(
            select(CourseActivity.id)
            .where(col(CourseActivity.course_id) == activity.course_id)
            .where(col(CourseActivity.name) == name)
            .where(col(CourseActivity.id) != activity.id)
        )
    ).first()


async def apply_activity(session: AsyncSession, workspace_id: UUID, text: str | None) -> list[Problem]:
    """Project an activity's settings file into its row (`Watch.apply`)."""
    workspace = await session.get(Workspace, workspace_id)
    if workspace is None or workspace.activity_id is None:
        return [Problem(where="", what="This isn't an activity's files.")]
    activity = await session.get(CourseActivity, workspace.activity_id)
    if activity is None:
        return [Problem(where="", what="The activity is gone.")]
    settings, problems = parse_settings(ActivitySettings, text)
    if settings is None:
        return problems

    try:
        zone = find_zone(settings.time_zone).key
    except ValueError as reason:
        zone = None
        problems.append(Problem(where="/time_zone", what=str(reason)))
    released_at = None
    if zone is not None:
        try:
            released_at = wall_clock_to_instant(settings.release, zone)
        except ValueError as reason:
            problems.append(Problem(where="/release", what=str(reason)))

    if await _namesake(session, activity, settings.name) is not None:
        problems.append(UNIQUENESS_PROBLEMS[ONE_NAME_PER_COURSE].model_copy())
    slug_holder = (
        await session.exec(
            select(ActivitySlug.activity_id).where(col(ActivitySlug.slug) == settings.slug)
        )
    ).first()
    if slug_holder is not None and slug_holder != activity.id:
        problems.append(UNIQUENESS_PROBLEMS[ONE_SLUG].model_copy())

    problems += _model_problems(settings.tutor, "/tutor")
    own = await _paths(session, workspace_id)
    course_files = await filesystems.find(session, "course", course_id=activity.course_id)
    problems += _instruction_problems(
        settings.tutor.instructions,
        "/tutor/instructions",
        {"/course/": await _paths(session, course_files), "/activity/": own},
    )

    starter_paths: list[placing.Segments] = []
    for index, entry in enumerate(settings.starter_files):
        where = f"/starter_files/{index}"
        at = in_activity(entry.path)
        if at is None:
            problems.append(Problem(where=f"{where}/path", what="A path in /activity/, as /activity/main.py."))
        elif at == (SETTINGS,):
            problems.append(Problem(where=f"{where}/path", what="The settings aren't a starter file."))
        else:
            starter_paths.append(at)
            if at not in own:
                problems.append(
                    Problem(where=f"{where}/path", what=f"{entry.path} isn't there yet: skipped until it is.", blocks=False)
                )
        if entry.metadata is None:
            continue
        shown_above = in_activity(entry.metadata)
        if shown_above is None:
            problems.append(
                Problem(where=f"{where}/metadata", what="A markdown file in /activity/, as /activity/INSTRUCTIONS.md.")
            )
        elif shown_above in own and own[shown_above].is_folder:
            problems.append(Problem(where=f"{where}/metadata", what="A file, not a folder."))
        elif shown_above not in own:
            problems.append(
                Problem(
                    where=f"{where}/metadata",
                    what=f"{entry.metadata} isn't there yet: nothing is shown above it until it is.",
                    blocks=False,
                )
            )

    layout_path = None if settings.layout_file is None else in_activity(settings.layout_file)
    if settings.layout == "file_and_chat":
        if settings.layout_file is None:
            problems.append(Problem(where="/layout_file", what="Which starter file to show, as /activity/main.py."))
        elif layout_path is None or not any(layout_path[: len(entry)] == entry for entry in starter_paths):
            problems.append(Problem(where="/layout_file", what="One of the starter files, or a file in a starter folder."))
        elif layout_path not in own:
            problems.append(
                Problem(
                    where="/layout_file",
                    what=f"{settings.layout_file} isn't there yet: nothing is shown beside the chat until it is.",
                    blocks=False,
                )
            )
        elif own[layout_path].is_folder:
            problems.append(Problem(where="/layout_file", what="A file, not a folder."))

    if any(problem.blocks for problem in problems) or released_at is None or zone is None:
        return problems

    before = activity.workspace_config
    config = WorkspaceConfig(
        tutor_enabled=settings.tutor.answers,
        guest_links=settings.guest_links,
        tutor=TutorConfig(**settings.tutor.model_dump(exclude={"answers"})),
        starter_files=list(settings.starter_files),
        layout=settings.layout,
        layout_file=settings.layout_file,
    )
    try:
        async with session.begin_nested():
            if before is not None and before.guest_links and not config.guest_links:
                await guest_links.revoke_in_activity(session, activity.id)
            activity.name = settings.name
            # The file says the release to the minute, as a clock reads it; the
            # row may hold it closer (an activity made to open "now"). The same
            # reading keeps the row's instant.
            layout_path = release_of(activity)
            if (layout_path["release_local"], layout_path["time_zone"]) != (settings.release, zone):
                activity.released_at = released_at
            activity.time_zone = zone
            activity.peer_to_peer = settings.peer_to_peer
            activity.workspace_config = config
            session.add(activity)
            slug_row = (
                await session.exec(select(ActivitySlug).where(col(ActivitySlug.activity_id) == activity.id))
            ).first()
            if slug_row is None:
                session.add(ActivitySlug(activity_id=activity.id, slug=settings.slug))
            else:
                slug_row.slug = settings.slug
                session.add(slug_row)
            await session.flush()
    except IntegrityError as error:
        return [*problems, _find_uniqueness_problem(error)]
    return problems


async def apply_course(session: AsyncSession, workspace_id: UUID, text: str | None) -> list[Problem]:
    """Project a course's settings file into its row (`Watch.apply`)."""
    workspace = await session.get(Workspace, workspace_id)
    if workspace is None or workspace.course_id is None:
        return [Problem(where="", what="This isn't a course's files.")]
    course = await session.get(Course, workspace.course_id)
    if course is None:
        return [Problem(where="", what="The course is gone.")]
    settings, problems = parse_settings(CourseSettings, text)
    if settings is None:
        return problems

    namesake = (
        await session.exec(
            select(Course.id).where(col(Course.name) == settings.name).where(col(Course.id) != course.id)
        )
    ).first()
    if namesake is not None:
        problems.append(UNIQUENESS_PROBLEMS[ONE_COURSE_NAME].model_copy())
    problems += _model_problems(settings.tutor, "/tutor")
    problems += _instruction_problems(
        settings.tutor.instructions,
        "/tutor/instructions",
        {"/course/": await _paths(session, workspace_id), "/activity/": None},
    )
    if any(problem.blocks for problem in problems):
        return problems

    try:
        async with session.begin_nested():
            course.name = settings.name
            course.tutor_config = settings.tutor
            session.add(course)
            await session.flush()
    except IntegrityError as error:
        return [*problems, _find_uniqueness_problem(error)]
    return problems


ONE_SLUG = "ix_activity_slugs_slug"
"""The unique index on activities' slugs, across every course."""
ONE_COURSE_NAME = "ix_courses_name"
"""The unique index on courses' names."""
UNIQUENESS_PROBLEMS: dict[str, Problem] = {
    ONE_NAME_PER_COURSE: Problem(where="/name", what="Another activity in this course has this name."),
    ONE_SLUG: Problem(where="/slug", what="Another activity has this link name."),
    ONE_COURSE_NAME: Problem(where="/name", what="Another course has this name."),
}
"""Each rule of the database's that a settings file may break, by name, and
the problem it is: the check before the write says the same."""


def _find_uniqueness_problem(error: IntegrityError) -> Problem:
    """The problem for a version whose checks passed but whose write broke
    a rule of the database's: another write took the same name or link name
    a moment before, between the check and the write. Said as the check
    would have said it, had it looked a moment later."""
    problem = UNIQUENESS_PROBLEMS.get(find_violated_constraint(error) or "")
    if problem is not None:
        return problem.model_copy()
    return Problem(where="", what="Something else took one of these values first. Try again.")


WATCHES: tuple[Watch, ...] = (
    Watch(kind="course", name=SETTINGS, title="Course settings", apply=apply_course, schema=course_schema),
    Watch(kind="activity", name=SETTINGS, title="Activity settings", apply=apply_activity, schema=activity_schema),
)


# -- what the database says now: the first file ----------------------------------


async def activity_settings_now(session: AsyncSession, activity: CourseActivity) -> ActivitySettings:
    """An activity's settings as its row holds them: what its first file
    says."""
    config = activity.workspace_config or WorkspaceConfig()
    slug = (
        await session.exec(select(ActivitySlug.slug).where(col(ActivitySlug.activity_id) == activity.id))
    ).first()
    release = release_of(activity)
    return ActivitySettings(
        name=activity.name,
        slug=slug or f"activity-{str(activity.id)[:8]}",
        release=release["release_local"],
        time_zone=release["time_zone"],
        peer_to_peer=activity.peer_to_peer,
        guest_links=config.guest_links,
        starter_files=list(config.starter_files),
        layout=config.layout,
        layout_file=config.layout_file,
        tutor=ActivityTutor(answers=config.tutor_enabled, **config.tutor.model_dump()),
    )


def course_settings_now(course: Course) -> CourseSettings:
    """A course's settings as its row holds them."""
    return CourseSettings(name=course.name, tutor=course.tutor_config or TutorConfig())


Kind = Literal["course", "activity"]


async def ensure(kind: Kind, owner: UUID, user: UUID) -> UUID:
    """The course's or the activity's files, holding a settings file: made
    from the database the first time, on behalf of `user`. Answers the
    workspace's id."""
    async with db.session() as session:
        owner_row = await session.get(Course if kind == "course" else CourseActivity, owner)
        if owner_row is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, f"no such {kind}")
        scope = {"course_id": owner} if kind == "course" else {"activity_id": owner}
        workspace_id = await filesystems.ensure_workspace(session, kind, **scope)
        if await get_backend().schema.tree.at_root(session, workspace_id, SETTINGS) is not None:
            return workspace_id
        await session.refresh(owner_row)
        if isinstance(owner_row, Course):
            first = course_settings_now(owner_row)
        else:
            first = await activity_settings_now(session, owner_row)
    await place(workspace=workspace_id, files={SETTINGS: text_of(first)}, user=user, overwrite=False, warm=False)
    await get_backend().watcher.check(workspace_id)
    return workspace_id


async def author_for(session: AsyncSession, course_id: UUID) -> UUID | None:
    """Who a change nobody asked for is written as, in a course's files: its
    first instructor, else its first assistant, else the first platform
    admin. None when there is nobody."""
    staff = (
        await session.exec(
            select(CourseEnrollment.user_id)
            .where(col(CourseEnrollment.course_id) == course_id)
            .where(col(CourseEnrollment.role).in_(("instructor", "assistant")))
            .order_by(case((col(CourseEnrollment.role) == "instructor", 0), else_=1), col(CourseEnrollment.user_id))
        )
    ).first()
    if staff is not None:
        return staff
    return (await session.exec(select(User.id).where(col(User.platform_admin)).order_by(col(User.id)))).first()


async def write_first_settings_files() -> None:
    """Every course and activity that has no settings file yet gets one
    from its row (`ensure`), written as `author_for` its course. At start,
    so staff find the file in its files from the first. One that has nobody
    to write as keeps waiting, and says so."""
    try:
        async with db.session() as session:
            has_file = (
                select(Workspace.id)
                .join(WatchedFile, col(WatchedFile.workspace_id) == col(Workspace.id))
                .where(col(WatchedFile.name) == SETTINGS)
                # A row for a file that isn't there says so: no version.
                .where(col(WatchedFile.checked_version).is_not(None))
            )
            activities = (
                await session.exec(
                    select(CourseActivity.id, CourseActivity.course_id).where(
                        ~select(Workspace.id)
                        .where(col(Workspace.kind) == "activity")
                        .where(col(Workspace.activity_id) == col(CourseActivity.id))
                        .where(col(Workspace.id).in_(has_file))
                        .exists()
                    )
                )
            ).all()
            courses = (
                await session.exec(
                    select(Course.id).where(
                        ~select(Workspace.id)
                        .where(col(Workspace.kind) == "course")
                        .where(col(Workspace.course_id) == col(Course.id))
                        .where(col(Workspace.id).in_(has_file))
                        .exists()
                    )
                )
            ).all()
    except Exception:
        _log.exception("finding the courses and activities with no settings file yet")
        return
    pending: list[tuple[Kind, UUID, UUID]] = [
        *(("course", course_id, course_id) for course_id in courses),
        *(("activity", activity_id, course_id) for activity_id, course_id in activities),
    ]
    for kind, owner, course_id in pending:
        try:
            async with db.session() as session:
                author = await author_for(session, course_id)
            if author is None:
                _log.warning("%s %s has no settings file yet: nobody to write it as", kind, owner)
                continue
            await ensure(kind, owner, author)
        except Exception:
            _log.exception("writing the first settings file of %s %s", kind, owner)


async def dry_run(kind: Kind, workspace_id: UUID, text: str) -> list[Problem]:
    """What `text` would bring as this settings file, changing nothing."""
    apply = apply_course if kind == "course" else apply_activity
    async with db.session() as session:
        transaction = await session.begin_nested()
        try:
            return await apply(session, workspace_id, text)
        finally:
            await transaction.rollback()


async def edit(kind: Kind, owner: UUID, user: UUID, change: Callable[[dict[str, Any]], None]) -> list[Problem]:
    """Change a course's or an activity's settings the one way they change:
    by writing its settings file, on behalf of `user`, who the caller has
    checked may. Takes effect before this answers. A change that would bring
    a problem is refused (422, the problems as the detail) and not written;
    a file that isn't JSON now is a 409, since there is nothing to change.
    Answers the notes the new version brings."""
    workspace_id = await ensure(kind, owner, user)
    async with db.session() as session:
        node = await get_backend().schema.tree.at_root(session, workspace_id, SETTINGS)
        text = None if node is None else await placing.text_of(get_backend().schema, session, node)
    try:
        data = json.loads(text or "")
        assert isinstance(data, dict)
    except (ValueError, AssertionError):
        raise HTTPException(
            status.HTTP_409_CONFLICT, f"The {SETTINGS} in its files isn't a JSON object now: fix it there first."
        )
    change(data)
    new_text = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    problems = await dry_run(kind, workspace_id, new_text)
    if any(problem.blocks for problem in problems):
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY, [problem.model_dump() for problem in problems]
        )
    await place(workspace=workspace_id, files={SETTINGS: new_text}, user=user, warm=False)
    await get_backend().watcher.check(workspace_id)
    return problems
