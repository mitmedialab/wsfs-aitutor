"""Who may do what: the one place a role is read.

TWO KINDS OF ROLE, AND ONLY ONE IS GLOBAL. A user is a platform admin or not
(`users.platform_admin`). Everything else belongs to a course: `student`,
`assistant` or `instructor` is on the user's enrolment there
(`course_enrollments.role`), and says nothing about any other course.

Three questions, answered here and nowhere else:

- `is_platform_admin`: may do anything, in any course, and run the platform
  (make courses and users, enrol people, the encode/decode panel);
- `role_in_course`: what this user is in this course, if enrolled;
- `may_administer_course`: a platform admin, or this course's assistant or
  instructor. They get the course's admin panels, see its activities before
  their dates, and may join its students' shared workspaces. That is what
  "not a student" means, relative to a course: somebody staffing one course
  is a student everywhere else.

Nothing is cached. A role changed by an admin holds from the next request.
"""

from database.models.course_enrollment import CourseEnrollment, CourseRole
from database.models.course_event import CourseEvent
from database.models.user import User
from database.sqlmodel_utils.associations import ID

from fastapi import HTTPException, status
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from typing import cast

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
    enrolments, say): a platform admin, or an assistant or instructor there."""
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
    """Waits for activities' dates and keeps out of other students' workspaces
    in this course. Anybody who doesn't administer the course, enrolled or not."""
    return not await may_administer_course(session, user_id, course_id)


async def may_use_admin(session: AsyncSession, user_id: ID) -> bool:
    """The admin page at all: a platform admin, or staff somewhere."""
    if await is_platform_admin(session, user_id):
        return True
    return len(await staffed_courses(session, user_id)) > 0


async def course_of_event(session: AsyncSession, course_event_id: ID) -> ID | None:
    """The course an activity belongs to; None if there is no such activity."""
    return (
        await session.exec(
            select(CourseEvent.course_id).where(CourseEvent.id == course_event_id)
        )
    ).one_or_none()


NOT_YOURS = "You do not administer this course."
"""The detail of every 403 `require_course` and `require_event` raise."""


async def require_course(session: AsyncSession, user_id: ID, course_id: ID) -> None:
    """Refuse (403) unless this user may administer the course."""
    if not await may_administer_course(session, user_id, course_id):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=NOT_YOURS)


async def require_event(
    session: AsyncSession, user_id: ID, course_event_id: ID
) -> None:
    """Refuse (403) unless this user may administer the event's course.

    A platform admin passes whether or not the event exists, so a route answers
    them as it always has (a 404, say). Anybody else is refused for an event
    there is no course to check against."""
    if await is_platform_admin(session, user_id):
        return
    course_id = await course_of_event(session, course_event_id)
    if course_id is None or not await may_administer_course(
        session, user_id, course_id
    ):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=NOT_YOURS)
