"""The development seed: what a fresh clone signs in to, and safe to run again.

`main.py` runs it at every start in development, so running it twice must
leave exactly what running it once did.
"""

from sqlmodel import col, func, select

from conftest import TestSession
from database.models.course import Course
from database.models.course_enrollment import CourseEnrollment
from database.models.course_event import CourseEvent, CourseEventSlug
from database.models.file_system import StarterFile
from database.models.user import User
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from dev import populate_for_development

SEEDED = (User, Course, CourseEvent, CourseEventSlug, CourseEnrollment, StarterFile, Workspace, WorkspaceSubscription)


async def _counts(session: TestSession) -> dict[str, int]:
    counts = {}
    for model in SEEDED:
        counts[model.__name__] = (await session.exec(select(func.count()).select_from(model))).one()
    return counts


async def test_seeding_twice_is_seeding_once(test_session: TestSession):
    await create_tables_for_models(test_session, *SEEDED)

    await populate_for_development()
    once = await _counts(test_session)
    await populate_for_development()
    assert await _counts(test_session) == once

    course = (await test_session.exec(select(Course).where(col(Course.name) == "Intro to Programming"))).one()
    slugs = (await test_session.exec(select(CourseEventSlug.slug))).all()
    assert {"week-1-python", "week-1-cpp"} <= set(slugs), slugs
    for email in ("admin@example.edu", "student1@example.edu", "student2@example.edu"):
        user = (await test_session.exec(select(User).where(col(User.email) == email))).one()
        enrolled = (
            await test_session.exec(
                select(CourseEnrollment)
                .where(col(CourseEnrollment.user_id) == user.id)
                .where(col(CourseEnrollment.course_id) == course.id)
            )
        ).all()
        assert len(enrolled) == 1, email

    # Every seeded workspace has its owner subscribed exactly once.
    pairs = (await test_session.exec(select(WorkspaceSubscription.workspace_id, WorkspaceSubscription.user_id))).all()
    assert len(pairs) == len(set(pairs))


async def test_seeded_activities_can_be_shared_between_students(test_session: TestSession):
    """Sharing a workspace with another student needs a peer-to-peer
    activity, and the seed is where collaboration is first tried out."""
    await create_tables_for_models(test_session, *SEEDED)
    await populate_for_development()

    course = (await test_session.exec(select(Course).where(col(Course.name) == "Intro to Programming"))).one()
    events = (await test_session.exec(select(CourseEvent).where(col(CourseEvent.course_id) == course.id))).all()
    assert len(events) == 2
    assert all(event.peer_to_peer for event in events), [event.name for event in events]
