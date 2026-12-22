"""The activities a signed-in user sees."""

from database.models.course import Course
from database.models.course_enrollment import CourseEnrollment, CourseRole
from database.models.course_activity import (
    CourseActivity,
    ActivityRoleAccessBlock,
    ActivitySlug,
    ActivityUserAccessBlock,
    is_released,
)
from routes import roles
from routes.dependencies import DBSessionDependency, UserIDDependency
from utils.time import instant_to_wall_clock, now, zone_or_utc
from utils.base58 import encode_uuid

from fastapi import APIRouter
from pydantic import BaseModel
from sqlmodel import col, select

from datetime import datetime
from typing import cast


router = APIRouter(prefix="/activity")


class Release(BaseModel):
    """When an activity opens to students, as the server answers it."""

    released_at: str
    """The instant, ISO 8601, with the offset `time_zone` has then:
    `2027-01-05T09:00:00-05:00`."""
    time_zone: str
    """The IANA zone staff set it in, and it is shown in: `America/New_York`."""
    release_local: str
    """What a clock in `time_zone` reads then, without an offset:
    `2027-01-05T09:00`. What the admin panels edit."""


def release_fields(released_at: datetime, time_zone: str) -> dict[str, str]:
    """A `Release`'s fields, for any model that has them: `released_at`
    shown in `time_zone`, or in UTC if that zone has left the server's zone
    database since it was set."""
    place = zone_or_utc(time_zone)
    return dict(
        released_at=released_at.astimezone(place).isoformat(),
        time_zone=place.key,
        release_local=instant_to_wall_clock(released_at, place.key),
    )


def release_of(event: CourseActivity) -> dict[str, str]:
    """`event`'s `Release` fields (`release_fields`)."""
    return release_fields(event.released_at, event.time_zone)


class ActivityEntry(Release):
    """An activity in a list."""

    id: str
    """Its encoded id."""
    name: str
    available: bool
    """Whether the asker may open it now: always, for somebody who
    administers its course; for a student, once it is released."""
    slug: str | None = None
    """What its links open it by, `/app/?activity=<slug>`. `None` if it has
    none yet: `/app/?activity=<id>` opens it too."""


def activity_to_entry(
    event: CourseActivity, is_student: bool, current: datetime, slug: str | None = None
):
    """`event` as a list shows it, judged available as of `current`."""
    return ActivityEntry(
        id=encode_uuid(event.id),
        name=event.name,
        available=not is_student or is_released(event, current),
        slug=slug,
        **release_of(event),
    )


class EnrolledCourse(BaseModel):
    """A course the asker is enrolled in, and what they see of it."""

    id: str
    """Its encoded id."""
    name: str
    role: CourseRole
    """The asker's role in it."""
    administers: bool
    """Whether the asker may manage it in `/admin`: staff of this course, or a
    platform admin."""
    activities: list[ActivityEntry]
    """Its activities the asker may see, earliest released first. Hidden ones
    (a block on them or their role) are left out; ones not released yet are
    listed with `available` false, for a student."""


class GetAllActivities:
    class Response(BaseModel):
        courses: list[EnrolledCourse]
        """Every course the asker is enrolled in, by name (names are unique),
        including those with no activities yet."""


@router.get("/all", operation_id="activities.all")
async def get_activities_for_user(
    db_session: DBSessionDependency, user_id: UserIDDependency
) -> GetAllActivities.Response:
    """The courses this user is enrolled in, each with its activities as they
    see them there, in the order they are released: a block on them or on
    their role in that course hides one, and they wait for its release
    unless they administer that course (`routes/roles.py`). What the
    workspace page lists for somebody who arrives without an activity."""
    # Each role a `CourseRole`, though the column is a str: its check
    # constraint admits no other (`roles.role_in_course` says the same).
    memberships: list[tuple[Course, CourseRole]] = [
        (course, cast(CourseRole, role))
        for course, role in (
            await db_session.exec(
                select(Course, CourseEnrollment.role)
                .join(CourseEnrollment, CourseEnrollment.MatchToCourse())
                .where(CourseEnrollment.user_id == user_id)
                .order_by(col(Course.name), col(Course.id))
            )
        ).all()
    ]
    role_in = {course.id: role for course, role in memberships}

    events = (
        await db_session.exec(
            select(CourseActivity)
            .where(col(CourseActivity.course_id).in_(list(role_in)))
            .order_by(col(CourseActivity.released_at), col(CourseActivity.name))
        )
    ).all()
    event_ids = [event.id for event in events]

    slugs: dict = {}
    for event_id, slug in (
        await db_session.exec(
            select(ActivitySlug.activity_id, ActivitySlug.slug)
            .where(col(ActivitySlug.activity_id).in_(event_ids))
            .order_by(col(ActivitySlug.slug))
        )
    ).all():
        slugs.setdefault(event_id, slug)

    blocked_for_me = set(
        (
            await db_session.exec(
                select(ActivityUserAccessBlock.activity_id).where(
                    ActivityUserAccessBlock.user_id == user_id
                )
            )
        ).all()
    )
    blocked_for_roles = set(
        (
            await db_session.exec(
                select(
                    ActivityRoleAccessBlock.activity_id,
                    ActivityRoleAccessBlock.role,
                ).where(col(ActivityRoleAccessBlock.activity_id).in_(event_ids))
            )
        ).all()
    )
    platform_admin = await roles.is_platform_admin(db_session, user_id)

    current = now()
    activities: dict = {course.id: [] for course, _ in memberships}
    for event in events:
        role = role_in[event.course_id]
        if event.id in blocked_for_me or (event.id, role) in blocked_for_roles:
            continue
        activities[event.course_id].append(
            activity_to_entry(
                event,
                not roles.administers(platform_admin, role),
                current,
                slugs.get(event.id),
            )
        )

    return GetAllActivities.Response(
        courses=[
            EnrolledCourse(
                id=encode_uuid(course.id),
                name=course.name,
                role=role,
                administers=roles.administers(platform_admin, role),
                activities=activities[course.id],
            )
            for course, role in memberships
        ]
    )

