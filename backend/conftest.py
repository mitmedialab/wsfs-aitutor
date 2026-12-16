from cgi import test
from re import T
from database.root import db, Database
from database.sqlmodel_utils.management import create_tables_for_models, ModelTracker
from database.models.user import User
from database.models.course import Course
from database.models.course_event import CourseEvent
from database.models.relationships import CoursEventAssociation
from database.models.workspace import Workspace
from utils.environment_variable import set_test_override
from utils.base58 import encode_uuid

from routes.auth import create_access_token

from sqlmodel.ext.asyncio.session import AsyncSession

from httpx import ASGITransport, AsyncClient

from pytest import MonkeyPatch, fixture

import os
import uuid
from typing import Tuple

monkeypatch = MonkeyPatch()

set_test_override(True)


@fixture(scope="session")
async def test_db():
    echo = False  # can set to True for debugging
    null_pool = True  # necessary to ensure tests can be ran async
    db.connect(echo=echo, null_pool=null_pool)
    yield db
    await db.disconnect()


@fixture(scope="function")
async def test_session(test_db: Database):
    async with test_db.session() as session:
        yield session


TestSession = AsyncSession


@fixture(scope="session")
async def test_client():
    os.environ.setdefault("ENVIRONMENT", "test")
    from main import app

    async with AsyncClient(
        transport=ASGITransport(
            app=app  # type:ignore
        ),
        base_url="http://test",
    ) as client:
        yield client


TestClient = AsyncClient


@fixture(scope="function")
async def test_model_tracker(test_session: TestSession):
    yield ModelTracker(test_session)


TestModelTracker = ModelTracker


@fixture(scope="function")
async def test_student(test_session: TestSession, test_model_tracker: TestModelTracker):
    await create_tables_for_models(test_session, User)
    user = await User(email=encode_uuid(uuid.uuid4()), role="student").create(
        test_session
    )
    test_model_tracker.track(user)
    yield user
    await test_session.delete(user)


TestStudent = User


@fixture(scope="function")
async def test_admin(test_session: TestSession):
    await create_tables_for_models(test_session, User)
    user = await User(email=encode_uuid(uuid.uuid4()), role="admin").create(
        test_session
    )
    yield user
    await test_session.delete(user)


TestAdmin = User


@fixture(scope="function")
async def test_course(test_session: TestSession, test_model_tracker: TestModelTracker):
    await create_tables_for_models(test_session, Course)
    course = await Course(
        name=f"Test Course{encode_uuid(uuid.uuid4())}", description=""
    ).create(test_session)
    (await test_model_tracker.refresh()).track(course)
    yield course
    await test_session.delete(course)


TestCourse = Course


@fixture(scope="function")
async def test_course_event(
    test_session: TestSession,
    test_course: TestCourse,
    test_model_tracker: TestModelTracker,
):
    await create_tables_for_models(test_session, CourseEvent)
    course_event = await CourseEvent(
        name=f"Test Course Event{encode_uuid(uuid.uuid4())}",
        course_id=test_course.id,
        description="",
        chat_endpoint="",
    ).create(test_session)
    (await test_model_tracker.refresh()).track(course_event)
    yield course_event
    await test_session.delete(course_event)


TestCourseEvent = CourseEvent


@fixture(scope="function")
async def test_workspace(
    test_session: TestSession,
    test_student: TestStudent,
    test_course_event: TestCourseEvent,
    test_model_tracker: TestModelTracker,
):
    await create_tables_for_models(test_session, Workspace)
    workspace = await Workspace(
        name=f"Test Workspace{encode_uuid(uuid.uuid4())}",
        user_id=test_student.id,
        course_event_id=test_course_event.id,
    ).create(test_session)
    (await test_model_tracker.refresh()).track(workspace)
    yield workspace
    await test_session.delete(workspace)


TestWorkspace = Workspace


@fixture(scope="function")
async def test_admin_token(test_admin: TestAdmin):
    yield create_access_token(test_admin.id)


@fixture(scope="function")
async def test_admin_header(test_admin_token: str):
    yield ("Authorization", f"Bearer {test_admin_token}")


TestAdminHeader = Tuple[str, str]


@fixture(scope="function")
async def test_student_token(test_student: TestStudent):
    yield create_access_token(test_student.id)


@fixture(scope="function")
async def test_student_header(test_student_token: str):
    yield ("Authorization", f"Bearer {test_student_token}")


TestStudentHeader = Tuple[str, str]
