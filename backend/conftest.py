"""The fixtures every backend test can ask for, by parameter name.

The database is the test stack's own Postgres (`cli/test.sh`), with no
migrations run on it: each fixture makes the tables it needs with
`create_tables_for_models`, and so must a test for any other table it uses.

Rows a fixture makes outlive the test: each teardown calls `delete` but
never commits it. Every name and email is made unique, so tests don't
collide.

The `Test...` names beside the fixtures are for annotating a test's
parameters: `test_course: TestCourse`.
"""

from database.root import db, Database
from database.sqlmodel_utils.management import create_tables_for_models, ModelTracker
from database.models.user import User
from database.models.course import Course
from database.models.course_activity import CourseActivity
from database.models.course_enrollment import CourseEnrollment
from database.models.relationships import ActivityAssociation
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

# Environment variables a deployment must set may be missing under test.
set_test_override(True)


@fixture(scope="session")
async def test_db():
    """The app's own `db`, connected once for the whole run and without a
    pool, so a connection never outlives the event loop that opened it."""
    echo = False  # can set to True for debugging
    null_pool = True  # necessary to ensure tests can be ran async
    db.connect(echo=echo, null_pool=null_pool)
    yield db
    await db.disconnect()


@fixture(scope="function")
async def test_session(test_db: Database):
    """A session of the test's own. What it commits is seen by the routes,
    which use sessions of their own."""
    async with test_db.session() as session:
        yield session


TestSession = AsyncSession


@fixture(scope="function", autouse=True)
async def watched_files_settled():
    """Each test ends once the app has acted on every file it wrote that the
    app watches (`wsfs/watch.py`). A check still waiting when the test's
    event loop closed would never run, and would be reported as a task
    destroyed while pending, in whichever test happened to be running."""
    yield
    from wsfs import backend

    if backend.built():
        await backend.get_backend().watcher.settled()


@fixture(scope="session")
async def test_client():
    """An HTTP client calling `main.app` in-process, at `http://test`.

    The app's lifespan does not run, so nothing it does at startup is done.
    An exception a route raises reaches the test rather than becoming a 500.
    """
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
    """A `ModelTracker` the other fixtures add what they make to."""
    yield ModelTracker(test_session)


TestModelTracker = ModelTracker


@fixture(scope="function")
async def test_student(test_session: TestSession, test_model_tracker: TestModelTracker):
    """A new user who is not a platform admin and is enrolled nowhere. Their
    email is a random string, not an address."""
    await create_tables_for_models(test_session, User)
    user = await User(email=encode_uuid(uuid.uuid4())).create(
        test_session
    )
    test_model_tracker.track(user)
    yield user
    await test_session.delete(user)


TestStudent = User


@fixture(scope="function")
async def test_admin(test_session: TestSession):
    """A new platform admin, enrolled nowhere."""
    await create_tables_for_models(test_session, User)
    user = await User(email=encode_uuid(uuid.uuid4()), platform_admin=True).create(
        test_session
    )
    yield user
    await test_session.delete(user)


TestAdmin = User


@fixture(scope="function")
async def test_course(test_session: TestSession, test_model_tracker: TestModelTracker):
    """A new course with nobody enrolled."""
    await create_tables_for_models(test_session, Course)
    course = await Course(
        name=f"Test Course{encode_uuid(uuid.uuid4())}", description=""
    ).create(test_session)
    (await test_model_tracker.refresh()).track(course)
    yield course
    await test_session.delete(course)


TestCourse = Course


@fixture(scope="function")
async def test_activity(
    test_session: TestSession,
    test_course: TestCourse,
    test_model_tracker: TestModelTracker,
):
    """A new activity in `test_course`, dated now (so open to students), not
    peer-to-peer, with no slug, settings or starter files."""
    await create_tables_for_models(test_session, CourseActivity)
    activity = await CourseActivity(
        name=f"Test Activity{encode_uuid(uuid.uuid4())}",
        course_id=test_course.id,
        chat_endpoint="",
    ).create(test_session)
    (await test_model_tracker.refresh()).track(activity)
    yield activity
    await test_session.delete(activity)


TestActivity = CourseActivity


@fixture(scope="function")
async def test_workspace(
    test_session: TestSession,
    test_student: TestStudent,
    test_activity: TestActivity,
    test_model_tracker: TestModelTracker,
):
    """`test_student`'s workspace in `test_activity`, not shared.

    `test_student` is enrolled in the course, as a student, since a workspace
    is reached only by somebody its course lets in (`routes/filesystems.py`).
    No `WorkspaceSubscription` is made, so routes that check one (most
    under `/workspace` and `/wsfs`) refuse even its owner until the test
    makes it.
    """
    await create_tables_for_models(test_session, Workspace, CourseEnrollment)
    await CourseEnrollment(
        user_id=test_student.id, course_id=test_activity.course_id
    ).create(test_session)
    workspace = await Workspace(
        name=f"Test Workspace{encode_uuid(uuid.uuid4())}",
        user_id=test_student.id,
        activity_id=test_activity.id,
    ).create(test_session)
    (await test_model_tracker.refresh()).track(workspace)
    yield workspace
    await test_session.delete(workspace)


TestWorkspace = Workspace


@fixture(scope="function")
async def test_admin_token(test_admin: TestAdmin):
    """An access token for `test_admin`."""
    yield create_access_token(test_admin.id)


@fixture(scope="function")
async def test_admin_header(test_admin_token: str):
    """`test_admin`'s `Authorization` header, as a `(name, value)` pair:
    pass `headers=[test_admin_header]`."""
    yield ("Authorization", f"Bearer {test_admin_token}")


TestAdminHeader = Tuple[str, str]


@fixture(scope="function")
async def test_student_token(test_student: TestStudent):
    """An access token for `test_student`."""
    yield create_access_token(test_student.id)


@fixture(scope="function")
async def test_student_header(test_student_token: str):
    """`test_student`'s `Authorization` header, as a `(name, value)` pair:
    pass `headers=[test_student_header]`."""
    yield ("Authorization", f"Bearer {test_student_token}")


TestStudentHeader = Tuple[str, str]
