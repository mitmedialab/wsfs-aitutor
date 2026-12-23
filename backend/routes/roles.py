"""Who may do what: the one place a role is read.

TWO KINDS OF ROLE, AND ONLY ONE IS GLOBAL. A user is a platform admin or not
(`users.platform_admin`). Everything else belongs to a course: `student`,
`assistant` or `instructor` is on the user's enrollment there
(`course_enrollments.role`), and says nothing about any other course.

Three questions, answered here and nowhere else:

- `is_platform_admin`: may do anything, in any course, and run the platform
  (make courses and users, enroll people, the encode/decode panel);
- `role_in_course`: what this user is in this course, if enrolled;
- `may_administer_course`: a platform admin, or this course's assistant or
  instructor. They get the course's admin panels, open its activities before
  they are released, and may join its students' shared workspaces. That is
  what "not a student" means, relative to a course: somebody staffing one
  course is a student everywhere else.

Nothing is cached. A role changed by an admin holds from the next request.
"""

from database.models.course_enrollment import CourseEnrollment, CourseRole
from database.models.course_activity import (
    CourseActivity,
    ActivityRoleAccessBlock,
    ActivityUserAccessBlock,
    is_released,
)
from database.models.user import User
from database.sqlmodel_utils.associations import ID

from fastapi import HTTPException, status
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from typing import cast

from utils.time import now, show_in_zone

STAFF: frozenset[CourseRole] = frozenset({"assistant", "instructor"})
"""The course roles that administer their course."""


async def is_platform_admin(session: AsyncSession, user_id: ID) -> bool:
    """Whether the user is a platform admin; False for no such user."""
    flag = (
        await session.exec(select(User.platform_admin).where(User.id == user_id))
    ).one_or_none()
    return bool(flag)


async def role_in_course(
    session: AsyncSession, user_id: ID, course_id: ID
) -> CourseRole | None:
    """The user's role in this course; None if not enrolled in it."""
    role = (
        await session.exec(
            select(CourseEnrollment.role).where(
                CourseEnrollment.user_id == user_id,
                CourseEnrollment.course_id == course_id,
            )
        )
    ).first()
    return cast(CourseRole | None, role)


async def staffed_courses(session: AsyncSession, user_id: ID) -> list[ID]:
    """The courses this user is an assistant or instructor in."""
    return list(
        (
            await session.exec(
                select(CourseEnrollment.course_id).where(
                    CourseEnrollment.user_id == user_id,
                    col(CourseEnrollment.role).in_(STAFF),
                )
            )
        ).all()
    )


def administers(platform_admin: bool, role: str | None) -> bool:
    """The rule itself, for a caller that already holds both facts (a list of
    enrollments, say): a platform admin, or an assistant or instructor there."""
    return platform_admin or role in STAFF


async def may_administer_course(
    session: AsyncSession, user_id: ID, course_id: ID
) -> bool:
    """A platform admin, or this course's assistant or instructor -- the
    people who are not students, relative to this course."""
    if await is_platform_admin(session, user_id):
        return True
    return administers(False, await role_in_course(session, user_id, course_id))


async def is_student_in(session: AsyncSession, user_id: ID, course_id: ID) -> bool:
    """Waits for activities' releases and keeps out of other students'
    workspaces in this course. Anybody who doesn't administer the course,
    enrolled or not."""
    return not await may_administer_course(session, user_id, course_id)


async def may_use_admin(session: AsyncSession, user_id: ID) -> bool:
    """The admin page at all: a platform admin, or staff somewhere."""
    if await is_platform_admin(session, user_id):
        return True
    return len(await staffed_courses(session, user_id)) > 0


async def course_of_activity(session: AsyncSession, activity_id: ID) -> ID | None:
    """The course an activity belongs to; None if there is no such activity."""
    return (
        await session.exec(
            select(CourseActivity.course_id).where(CourseActivity.id == activity_id)
        )
    ).one_or_none()


NOT_YOURS = "You do not administer this course."
"""The detail of every 403 `require_course` and `require_activity` raise."""


async def require_course(session: AsyncSession, user_id: ID, course_id: ID) -> None:
    """Refuse (403) unless this user may administer the course."""
    if not await may_administer_course(session, user_id, course_id):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=NOT_YOURS)


async def require_activity(
    session: AsyncSession, user_id: ID, activity_id: ID
) -> None:
    """Refuse (403) unless this user may administer the activity's course.

    For an activity that doesn't exist, a platform admin is told so (404), and
    anybody else is refused as for one that isn't theirs."""
    course_id = await course_of_activity(session, activity_id)
    if await is_platform_admin(session, user_id):
        if course_id is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="There is no such activity.")
        return
    if course_id is None or not await may_administer_course(
        session, user_id, course_id
    ):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=NOT_YOURS)


NOT_ENROLLED = "You are not enrolled in this activity's course."
NOT_FOR_YOU = "This activity is not open to you."


async def require_may_open(session: AsyncSession, user_id: ID, activity_id: ID) -> None:
    """Refuse (403) unless this user may open the activity.

    The rule `/activity/all` lists by, so a link opens exactly what the
    list offers:
    - enrolled in the activity's course, in any role (`NOT_ENROLLED`; also for
      an activity that doesn't exist, which isn't told apart);
    - not blocked from it, by name or by their role in that course
      (`NOT_FOR_YOU`; a platform admin is judged by their role there too);
    - a student waits for its release, `released_at` (the detail says when,
      on a clock in the zone it was set in); whoever administers the course
      doesn't.

    See `routes/__tests__/opening.py`.
    """
    event = (
        await session.exec(select(CourseActivity).where(CourseActivity.id == activity_id))
    ).one_or_none()
    role = None if event is None else await role_in_course(session, user_id, event.course_id)
    if event is None or role is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=NOT_ENROLLED)
    is_blocked = (
        await session.exec(
            select(ActivityUserAccessBlock.id).where(
                ActivityUserAccessBlock.activity_id == activity_id,
                ActivityUserAccessBlock.user_id == user_id,
            )
        )
    ).first() is not None or (
        await session.exec(
            select(ActivityRoleAccessBlock.id).where(
                ActivityRoleAccessBlock.activity_id == activity_id,
                ActivityRoleAccessBlock.role == role,
            )
        )
    ).first() is not None
    if is_blocked:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=NOT_FOR_YOU)
    if not administers(await is_platform_admin(session, user_id), role) and not is_released(
        event, now()
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"This activity opens at {show_in_zone(event.released_at, event.time_zone)}.",
        )
