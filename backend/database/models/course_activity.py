from database.models.user import WithUserReference
from database.models.course import Course, TutorConfig, WithCourseReference
from database.sqlmodel_utils.associations import ID, ForeignKeyField, WithTime
from database.sqlmodel_utils.tablenames import tablename
from database.sqlmodel_utils.factory import Factory
from database.sqlmodel_utils.columns import PydanticAsJSONColumn

from utils.time import now

import pydantic
from pydantic import BaseModel
from sqlalchemy import Index, UniqueConstraint
from sqlalchemy.schema import SchemaItem
from sqlmodel import Field, SQLModel, TIMESTAMP, and_, select, Column
from sqlmodel.ext.asyncio.session import AsyncSession

from abc import ABC as IsAbstractClass
from datetime import datetime
from typing import ClassVar, Literal, Optional


class StarterFileSetting(BaseModel):
    """One of an activity's starter files, as its settings name it
    (`starter_files` in `/activity/settings.json`): a file or a folder in
    the activity's files, and the markdown file shown above it in each
    student's work. Titled and described for the staff who read the form."""

    model_config = pydantic.ConfigDict(extra="forbid", title="Starter file")

    path: str = pydantic.Field(
        title="File or folder",
        description=(
            "A file in this activity's files, /activity/main.py, or a folder and "
            "everything in it, /activity/data/. Each student's work is given it once, "
            "at the same path."
        ),
    )
    metadata: str | None = pydantic.Field(
        default=None,
        title="Shown above it",
        description=(
            "A markdown file in this activity's files, /activity/INSTRUCTIONS.md, shown "
            "above this starter file in each student's work, and named to the tutor when "
            "the file is on screen. For a folder, above each file in it."
        ),
    )


class WorkspaceConfig(BaseModel):
    """Settings an instructor sets per activity, stored as JSON.

    Add a field here for anything an experiment needs to switch per activity:
    a new field with a default needs no migration, since rows written before it
    existed read back with the default.
    """

    tutor_enabled: bool = pydantic.Field(
        default=True,
        title="The tutor answers",
        description="Off, a question to the tutor is answered with a short refusal instead: for an exam, say.",
    )
    """Whether the tutor answers in this activity's workspaces. Off, a question
    is answered with a short refusal instead (see `routes/tutor_settings.py`)
    -- for an exam, say."""

    guest_links: bool = pydantic.Field(
        default=False,
        title="Guest links",
        description=(
            "Lets the owner of each workspace in this activity make a guest link. Anyone "
            "holding the link gets into that one workspace with no account, and so does "
            "anyone signed in who opens it, even if they are not in the course, are blocked "
            "from this activity, or could not join because it isn't peer-to-peer. Turning "
            "this off ends every guest link in the activity."
        ),
    )
    """Whether the owner of a workspace in this activity may make a guest
    link: one that lets somebody in without an account or an enrollment, to
    that one workspace (see `routes/workspace/guest_links.py`). The link is
    the permission, so it lets in whoever holds it, past every rule of the
    course: enrollment, blocks, peer-to-peer. Turning it off ends every guest
    link in the activity, and the access of everybody who came in by one."""

    tutor: TutorConfig = pydantic.Field(
        default_factory=TutorConfig,
        title="Tutor",
        description=(
            "How the tutor behaves in this activity. A setting left unset here is the "
            "course's. How it teaches is in the activity's TUTOR.md file, and the course's."
        ),
    )
    """How the tutor behaves in this activity, over its course's
    (`Course.tutor_config`). See `routes/tutor_settings.py`."""

    starter_files: list[StarterFileSetting] = pydantic.Field(default_factory=list)
    """Files in the activity's files (`/activity`) that each student's work
    is given once, at the same path: a file, or a folder and everything in
    it, each with the markdown file shown above it, if any
    (`routes/workspace/starter_files.py`)."""

    layout: Literal["full", "file_and_chat", "chat"] = "full"
    """What a student's workspace shows: the files and editors with the
    tutor beside them; one file with the tutor beside it; or the tutor
    alone."""

    layout_file: str | None = None
    """The one file `file_and_chat` shows: a starter file's path."""


ONE_NAME_PER_COURSE = "course_activities_course_id_name_key"
"""The unique constraint on an activity's course and name. A write that
breaks it lost a race to another that took the name first, and is answered
as the check before it would have been (`database.sqlmodel_utils.locks.find_violated_constraint`)."""


class CourseActivity(
    WithCourseReference,
    WithTime,
    Factory,
    tablename("plural"),
    table=True,
):
    """An activity in a course: what a link opens, and what each student
    gets a workspace in. Students may open it from `released_at` on
    (`is_released`); staff may open it at any time (`routes.roles`). Its
    `timestamp` is only when it was made. Its name is unique within its
    course, exactly as written (`ONE_NAME_PER_COURSE`): the admin routes
    and its settings file check first, and the database holds every row to
    it."""

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        UniqueConstraint("course_id", "name", name=ONE_NAME_PER_COURSE),
    )

    course_id: ID = ForeignKeyField(Course, index=False, ondelete="CASCADE", description="The id of the associated course.")
    """Indexed by `ONE_NAME_PER_COURSE`, which it leads: one index, not two."""

    name: str = Field(nullable=False, description="The name of the activity.")

    released_at: datetime = Field(
        sa_type=TIMESTAMP(timezone=True),  # pyright: ignore[reportArgumentType]
        nullable=False,
        index=True,
        default_factory=now,
        description="When students may open it.",
    )
    """The instant it opens to students. Staff set it as a wall-clock time
    in `time_zone`, and the admin routes convert it
    (`utils.time.wall_clock_to_instant`). Defaults to the moment the row is
    made: open at once."""

    time_zone: str = Field(
        default="UTC",
        nullable=False,
        sa_column_kwargs={"server_default": "UTC"},
        description="The IANA time zone its release was set in, and is shown in.",
    )
    """The IANA name of the zone staff set the release in
    (`America/New_York`). It doesn't change when it opens, which
    `released_at` holds; it says how to show and edit that instant: `09:00
    EST`, not `14:00 UTC`."""

    peer_to_peer: bool = Field(
        default=False,
        description="Whether the activity can be shared peer-to-peer or not.",
    )

    workspace_config: Optional[WorkspaceConfig] = Field(
        default=None,
        sa_column=Column(PydanticAsJSONColumn(WorkspaceConfig, none_as_null=False), nullable=True),
    )
    """The activity's settings; None for the defaults. Stored as a JSON
    `null` rather than SQL NULL (`none_as_null=False`), so `IS NULL` does not
    find an activity without settings."""

    @classmethod
    async def Supports_Peer_to_Peer(cls, db_session: AsyncSession, activity_id: ID):
        """The activity's `peer_to_peer`. `Exception` if there is no such activity.

        Read from the database each time, so a change holds from the next
        request (`test_turning_peer_to_peer_on_holds_from_the_next_request`).
        """
        peer_to_peer = (
            await db_session.exec(select(cls.peer_to_peer).where(cls.id == activity_id))
        ).one_or_none()
        if peer_to_peer is None:
            raise Exception(f"Activity with id {activity_id} not found.")
        return peer_to_peer

    @classmethod
    async def Get_Config(
        cls, db_session: AsyncSession, activity_id: ID
    ) -> Optional[WorkspaceConfig]:
        """The activity's settings; None for the defaults. `Exception` if
        there is no such activity."""
        activity = (
            await db_session.exec(select(cls).where(cls.id == activity_id))
        ).one_or_none()
        if not activity:
            raise Exception(f"Activity with id {activity_id} not found.")
        return activity.workspace_config


def is_released(activity: CourseActivity, current: datetime) -> bool:
    """Whether students may open `activity` as of `current`: from its
    `released_at` on, that instant included. Whoever administers its course
    doesn't wait (`routes.roles.require_may_open`)."""
    return activity.released_at <= current


class WithActivityReference(SQLModel, IsAbstractClass):
    """A base class for models that have a reference to an activity."""

    activity_id: ID = ForeignKeyField(
        CourseActivity,
        nullable=False,
        description="The id of the associated activity.",
        ondelete="CASCADE",
    )
    """The id of the associated activity."""

    @classmethod
    def MatchToActivity(cls):
        """The join condition to `CourseActivity`."""
        return and_(cls.activity_id == CourseActivity.id)


class ActivityRoleAccessBlock(
    WithActivityReference,
    Factory,
    tablename("plural"),
    table=True,
):
    """Hides an activity from the list everybody with this role in its
    course sees (`/activity/all`). A platform admin is judged by their
    role there too."""

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        Index("ix_activity_role_access_blocks_one_per_role", "activity_id", "role", unique=True),
    )

    activity_id: ID = ForeignKeyField(CourseActivity, index=False, ondelete="CASCADE", description="The id of the associated activity.")
    """Indexed by `..._one_per_role`, which it leads: one index, not two."""

    role: str = Field(
        nullable=False,
        description="A role that is restricted from accessing the activity.",
    )


class ActivityUserAccessBlock(
    WithActivityReference,
    WithUserReference,
    Factory,
    tablename("plural"),
    table=True,
):
    """Hides an activity from one user, in the list they see
    (`/activity/all`)."""

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        Index("ix_activity_user_access_blocks_one_per_person", "activity_id", "user_id", unique=True),
    )

    activity_id: ID = ForeignKeyField(CourseActivity, index=False, ondelete="CASCADE", description="The id of the associated activity.")
    """Indexed by `..._one_per_person`, which it leads: one index, not two."""


class ActivitySlug(
    WithActivityReference,
    Factory,
    tablename("plural"),
    table=True,
):
    """The name an activity's links open it by (`/app/?activity=<slug>`),
    unique across every course."""

    slug: str = Field(
        nullable=False,
        unique=True,
        description="The slug for the activity.",
        index=True,
    )
