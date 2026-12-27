"""The fixtures every backend test can ask for, by parameter name.

The database is the test stack's own Postgres (`cli/test.sh`), with no
migrations run on it: `test_db` makes every registered table once, as the
models declare them (which the migrations test holds equal to what the
migrations build).

EVERY TEST STARTS FROM EMPTY TABLES. After each test that reached the
database, `empty_tables` deletes every row of every table that has any (one
function call, `test_empty_every_table`, a few milliseconds), so no test sees
another's rows: a startup sweep over "every course" sweeps only its own, and a
test can be run twice in a row. The tables themselves stay, so the next test
does not pay to make them again. Names and emails are still made unique.

IN PARALLEL, with pytest-xdist (`pytest -n 2`): each worker gets a database
of its own, `<DB_NAME>_<worker>` (`gw0`, `gw1`, ...), made if missing, before
anything reads `DB_NAME`.

The `Test...` names beside the fixtures are for annotating a test's
parameters: `test_course: TestCourse`.
"""

import asyncio
import os


def _a_database_per_worker() -> None:
    """Under pytest-xdist, point this worker at a database of its own. Runs
    before `database.config` is imported, which reads `DB_NAME` once."""
    worker = os.environ.get("PYTEST_XDIST_WORKER")
    if not worker:
        return
    import asyncio

    import asyncpg

    base = os.environ.get("DB_NAME", "postgres")
    name = f"{base}_{worker}"
    host, _, port = os.environ.get("DB_HOST", "localhost:5556").partition(":")

    async def make() -> None:
        connection = await asyncpg.connect(
            user=os.environ.get("DB_USER", "postgres"),
            password=os.environ.get("DB_PASSWORD", "postgres"),
            host=host,
            port=int(port or 5432),
            database=base,
        )
        try:
            if not await connection.fetchval("SELECT 1 FROM pg_database WHERE datname = $1", name):
                await connection.execute(f'CREATE DATABASE "{name}"')
        finally:
            await connection.close()

    asyncio.run(make())
    os.environ["DB_NAME"] = name


_a_database_per_worker()

from database.root import db, Database
from database.sqlmodel_utils.management import create_tables_for_models, ModelTracker
from database.models.user import User
from database.models.course import Course
from database.models.course_activity import CourseActivity
from database.models.course_enrollment import CourseEnrollment
from database.models.workspace import Workspace
from utils.environment_variable import set_test_override
from utils.base58 import encode_uuid

from routes.auth import create_access_token

from sqlmodel.ext.asyncio.session import AsyncSession

from httpx import ASGITransport, AsyncClient

from pytest import MonkeyPatch, fixture
from sqlalchemy import text

import uuid
from typing import Tuple

monkeypatch = MonkeyPatch()

# Environment variables a deployment must set may be missing under test.
set_test_override(True)
os.environ["HOCUSPOCUS_SECRET"] = "only-for-tests"


@fixture(scope="function", autouse=True)
def documents_host(monkeypatch: MonkeyPatch):
    """What every test has for the documents' host (`wsfs/host.py`): a new one,
    with nothing open. The app's backend is built once, with this in it."""
    from wsfs import backend
    from wsfs.__tests__.stand_in_host import STAND_IN

    STAND_IN.reset()
    monkeypatch.setattr(backend, "from_environment", lambda: STAND_IN)
    return STAND_IN


DISPOSABLE_MARK = "wsfs-aitutor test database: emptied after every test"
_disposable_checked = False


async def refuse_a_database_that_is_not_disposable() -> None:
    """The tests empty every table after each test (`empty_tables`), so they
    must never be pointed at a database that holds anything worth keeping:
    `database.config` reads `backend/.env`, which on a developer's or a
    server's machine may name the real one. A database is taken as disposable
    when it carries this suite's mark (a comment on the database), or when it
    has no rows at all, in which case it is marked now. Anything else stops
    the run before a single row is written or deleted. To use a database that
    has rows on purpose, set TEST_DATABASE_IS_DISPOSABLE=1 once; it is marked
    then too."""
    global _disposable_checked
    if _disposable_checked:
        return
    async with db.engine.connect() as connection:
        mark = (
            await connection.execute(
                text("SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = current_database()")
            )
        ).scalar()
        if mark != DISPOSABLE_MARK and os.environ.get("TEST_DATABASE_IS_DISPOSABLE") != "1":
            tables = (
                await connection.execute(text("SELECT tablename FROM pg_tables WHERE schemaname = 'public'"))
            ).scalars().all()
            for table in tables:
                has_rows = (await connection.execute(text(f'SELECT EXISTS (SELECT 1 FROM "{table}")'))).scalar()
                if has_rows:
                    name = (await connection.execute(text("SELECT current_database()"))).scalar()
                    import pytest

                    pytest.exit(
                        f"Refusing to run: the database {name!r} has rows (in {table!r}) and is not marked as a "
                        "test database. The tests empty every table after each test. Point DB_NAME at an empty "
                        "database, use ./backend/cli/test.sh, or set TEST_DATABASE_IS_DISPOSABLE=1 if this "
                        "database really may be emptied.",
                        returncode=4,
                    )
        if mark != DISPOSABLE_MARK:
            name = (await connection.execute(text("SELECT current_database()"))).scalar()
            await connection.execute(text(f"COMMENT ON DATABASE \"{name}\" IS '{DISPOSABLE_MARK}'"))
            await connection.commit()
    _disposable_checked = True


@fixture(scope="session")
async def test_db():
    """The app's own `db`, connected once for the whole run and without a
    pool, so a connection never outlives the event loop that opened it."""
    echo = False  # can set to True for debugging
    null_pool = True  # necessary to ensure tests can be ran async
    db.connect(echo=echo, null_pool=null_pool)
    await refuse_a_database_that_is_not_disposable()
    # EVERY TABLE, ONCE, before any test: the app's (the same tables the
    # migrations build: `database/__tests__/migrations.py` holds them equal)
    # and any a test module declares. A test or a file of them then runs
    # alone on an empty database, rather than only after some other test
    # happened to make the tables it reads. `create_tables_for_models` in a
    # test is now a no-op, kept where it is for tests that declare models later.
    import database.models.all  # noqa: F401
    from sqlmodel import SQLModel

    async with db.engine.begin() as connection:
        await connection.run_sync(SQLModel.metadata.create_all)
    yield db
    await db.disconnect()


@fixture(scope="function")
async def test_session(test_db: Database):
    """A session of the test's own. What it commits is seen by the routes,
    which use sessions of their own."""
    async with test_db.session() as session:
        yield session


TestSession = AsyncSession


EMPTY_EVERY_TABLE = """
CREATE OR REPLACE FUNCTION test_empty_every_table() RETURNS integer LANGUAGE plpgsql AS $$
DECLARE t text; has_rows boolean; emptied integer := 0;
BEGIN
  -- Foreign keys are triggers; with them off, the tables can be emptied in any
  -- order. Every table that has rows is emptied, so none is left pointing at
  -- one that was.
  PERFORM set_config('session_replication_role', 'replica', true);
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I)', t) INTO has_rows;
    IF has_rows THEN
      EXECUTE format('DELETE FROM %I', t);
      emptied := emptied + 1;
    END IF;
  END LOOP;
  PERFORM set_config('session_replication_role', 'origin', true);
  RETURN emptied;
END $$
"""
"""DELETE, not TRUNCATE: TRUNCATE of the ~60 tables costs 150-350 ms even when
they are empty, and waits for any transaction a test left open; this costs
2-20 ms and waits for nothing."""

_emptying_ready = False


@fixture(scope="function", autouse=True)
async def empty_tables():
    """After the test (and after every other fixture's teardown, being the
    first one set up), empty every table that has rows. Does nothing for a
    test that never connected to the database."""
    yield
    global _emptying_ready
    if getattr(db, "engine", None) is None:
        return
    await refuse_a_database_that_is_not_disposable()
    async with db.engine.connect() as connection:
        if not _emptying_ready:
            await connection.execute(text(EMPTY_EVERY_TABLE))
            _emptying_ready = True
        await connection.execute(text("SELECT test_empty_every_table()"))
        await connection.commit()


@fixture(scope="function", autouse=True)
async def nothing_left_running():
    """Each test ends once the app has acted on every file it wrote that the
    app watches (`wsfs/watch.py`), has told the documents' host what it is to
    hear, and has written down every answer of the tutor's. Work still going when the test's event loop closed would never
    finish. A check is then reported as a task destroyed while pending, in
    whichever test happens to be running. An insert keeps its lock, and the
    next test waits for that for ever."""
    yield
    from wsfs import backend

    if backend.is_built():
        await backend.get_backend().errands.wait_until_done()
        await backend.get_backend().watcher.wait_until_settled()
    answers = [one for one in asyncio.all_tasks() if getattr(one.get_coro(), "__qualname__", "").startswith("Generations.")]
    if answers:
        _, endless = await asyncio.wait(answers, timeout=2)
        for one in endless:
            one.cancel()
        await asyncio.gather(*answers, return_exceptions=True)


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
