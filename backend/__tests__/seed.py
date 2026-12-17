"""The development seed: what a fresh clone signs in to, and safe to run again.

`main.py` runs it at every start in development, so running it twice must
leave exactly what running it once did.
"""

from uuid import UUID

from pytest import MonkeyPatch
from sqlmodel import col, func, select

from conftest import TestClient, TestSession
from database.models.course import Course
from database.models.course_enrollment import CourseEnrollment
from database.models.course_event import CourseEvent, CourseEventSlug
from database.models.file_system import StarterFile, StarterFilePlacement, StarterFileMetaData
from database.models.user import User
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from dev import PYTHON_STARTER, populate_for_development
from routes.__tests__.roles import tables as role_tables
from routes.auth import create_access_token
from routes.workspace import starter_files
from wsfs import models as wsfs
from wsfs import place as placing
from wsfs.backend import get_backend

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
        enrollments = (
            await test_session.exec(
                select(CourseEnrollment)
                .where(col(CourseEnrollment.user_id) == user.id)
                .where(col(CourseEnrollment.course_id) == course.id)
            )
        ).all()
        assert len(enrollments) == 1, email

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


async def test_a_seeded_workspace_gets_its_starter_file_on_its_owners_first_open(
    test_session: TestSession, test_client: TestClient, monkeypatch: MonkeyPatch
):
    """The seed makes workspaces with no files in them. The server gives a
    workspace its starter files when its owner opens it, seeded or not, so
    the quick start's `main.py` is there."""
    # No room filled in the background, to outlive this test.
    monkeypatch.setattr(starter_files, "warm_later", lambda *_: None)
    await create_tables_for_models(test_session, *SEEDED, StarterFileMetaData, StarterFilePlacement, *wsfs.TABLES)
    await role_tables(test_session)
    await populate_for_development()
    admin = (await test_session.exec(select(User).where(col(User.email) == "admin@example.edu"))).one()
    seeded_id = (
        await test_session.exec(
            select(Workspace.id)
            .join(CourseEventSlug, col(CourseEventSlug.course_event_id) == col(Workspace.course_event_id))
            .where(col(CourseEventSlug.slug) == "week-1-python", col(Workspace.user_id) == admin.id)
        )
    ).one()

    response = await test_client.get(
        "/workspace/default",
        params={"slug_or_course_event_id": "week-1-python"},
        headers={"Authorization": f"Bearer {create_access_token(admin.id)}"},
    )

    assert UUID(response.json()["raw_workspace_id"]) == seeded_id
    backend = get_backend()
    async with backend.database.session() as session:
        [(path, node)] = placing.held_paths(await backend.schema.tree.nodes(session, seeded_id)).items()
        assert (path, await placing.text_of(backend.schema, session, node)) == (("main.py",), PYTHON_STARTER)
