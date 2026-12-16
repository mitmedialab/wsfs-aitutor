"""The activities (course events) a signed-in user sees."""

from database.models.course import Course
from database.models.course_enrollment import CourseEnrollment
from database.models.course_event import (
    CourseEvent,
    CourseEventRoleAccessBlock,
    CourseEventUserAccessBlock,
)
from routes import roles
from routes.dependencies import DBSessionDependency, UserIDDependency
from utils.time import now, has_passed
from utils.base58 import encode_uuid, decode_uuid

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
from sqlmodel import col, select

from typing import Dict, List

router = APIRouter(prefix="/course-event")


class CourseEventEntry(BaseModel):
    """An activity in a list."""

    id: str
    """Its encoded id."""
    name: str
    iso_date: str
    """When it opens to students, ISO 8601 with its offset."""
    available: bool
    """Whether the asker may open it now: always, for somebody who
    administers its course; for a student, once its date has passed."""


def event_to_entry(event: CourseEvent, is_student: bool, current=now()):
    """`event` as a list shows it, judged available as of `current`.

    Always pass `current`: its default is the moment this module was
    imported, not the moment of the call.
    """
    available = not is_student or has_passed(current, event.timestamp)
    return CourseEventEntry(
        id=encode_uuid(event.id),
        name=event.name,
        iso_date=event.timestamp.isoformat(),
        available=available,
    )


class GetAllCourseEvents:
    class Response(BaseModel):
        course_events_by_course: Dict[str, List[CourseEventEntry]]


@router.get("/all", operation_id="course_events.all")
async def get_course_events_for_user(
    db_session: DBSessionDependency, user_id: UserIDDependency
) -> GetAllCourseEvents.Response:
    """The activities of every course this user is enrolled in, as they see
    them there: a block on their role in that course hides one, and they wait
    for its date unless they administer that course (`routes/roles.py`)."""
    query = (
        select(CourseEvent, Course.name, CourseEnrollment.role)
        .join(Course, CourseEvent.MatchToCourse())
        .join(CourseEnrollment, CourseEnrollment.MatchToCourse())
        .where(CourseEnrollment.user_id == user_id)
    )
    rows = (await db_session.exec(query)).all()

    blocked_for_me = set(
        (
            await db_session.exec(
                select(CourseEventUserAccessBlock.course_event_id).where(
                    CourseEventUserAccessBlock.user_id == user_id
                )
            )
        ).all()
    )
    blocked_for_roles = set(
        (
            await db_session.exec(
                select(
                    CourseEventRoleAccessBlock.course_event_id,
                    CourseEventRoleAccessBlock.role,
                ).where(
                    col(CourseEventRoleAccessBlock.course_event_id).in_(
                        [event.id for event, _, _ in rows]
                    )
                )
            )
        ).all()
    )
    platform_admin = await roles.is_platform_admin(db_session, user_id)

    current = now()
    response = GetAllCourseEvents.Response(course_events_by_course={})

    for event, course_name, role in rows:
        if event.id in blocked_for_me or (event.id, role) in blocked_for_roles:
            continue
        if course_name not in response.course_events_by_course:
            response.course_events_by_course[course_name] = []
        response.course_events_by_course[course_name].append(
            event_to_entry(event, not roles.administers(platform_admin, role), current)
        )

    return response


@router.get("/description", operation_id="course_event.description.get")
async def get_course_event_description(
    course_event_id: str, db_session: DBSessionDependency, user_id: UserIDDependency
) -> str:
    """An activity's description, by its encoded id, for the admin panels.

    403 unless the caller administers its course (`roles.require_event`); a
    student reads it in `/workspace/default`'s answer. 404 if there is none.
    """
    event_id = decode_uuid(course_event_id)
    await roles.require_event(db_session, user_id, event_id)
    course_event = (
        await CourseEvent.Get(db_session, lambda cls: cls.id == event_id)
    ).one_or_none()
    if not course_event:
        raise HTTPException(status_code=404, detail="Course event not found")
    return course_event.description
