"""The real backend on a spare port with a made-up class, for `seam.mjs`.

Run by `seam.mjs` with the backend's own Python (`poetry run python` in
`backend/`). It makes a database of its own in the Postgres it is pointed at
(`SEAM_DB_HOST`, `SEAM_DB_USER`, `SEAM_DB_PASSWORD`), drops what an earlier run
left there, and adds two routes that only this run has: who the made-up people
are, and a way to read the tables. `--keep`: start again on the database as it
is, as after a crash.
"""

import asyncio
import os
import sys
from contextlib import asynccontextmanager

DATABASE = "wsfs_seam"
HOST, _, PORT = os.environ.get("SEAM_DB_HOST", "127.0.0.1:5432").partition(":")
USER = os.environ.get("SEAM_DB_USER", "postgres")
PASSWORD = os.environ.get("SEAM_DB_PASSWORD", "postgres")
KEEP = "--keep" in sys.argv

sys.path.insert(0, os.getcwd())
os.environ.update(
    DB_HOST=f"{HOST}:{PORT or 5432}",
    DB_USER=USER,
    DB_PASSWORD=PASSWORD,
    DB_NAME=DATABASE,
    ENVIRONMENT="test",
    HOCUSPOCUS_SECRET=os.environ["SEAM_SECRET"],
    HOCUSPOCUS_URL=os.environ["SEAM_HOST_URL"],
    BLOB_S3_BUCKET="",
    JWT_SECRET_KEY="made up for the seam run",
)

import asyncpg  # noqa: E402
import uvicorn  # noqa: E402


async def make_database() -> None:
    connection = await asyncpg.connect(user=USER, password=PASSWORD, host=HOST, port=int(PORT or 5432), database="postgres")
    await connection.execute(f"drop database if exists {DATABASE} with (force)")
    await connection.execute(f"create database {DATABASE}")
    await connection.close()


if not KEEP:
    asyncio.run(make_database())

from fastapi import Body  # noqa: E402
from sqlalchemy import text  # noqa: E402
from sqlmodel import SQLModel  # noqa: E402

import database.models.all  # noqa: E402, F401
from database.root import db  # noqa: E402
from main import app  # noqa: E402
from routes.auth import create_access_token  # noqa: E402

people: dict[str, object] = {}
inner = app.router.lifespan_context


@app.get("/seam/who")
async def who() -> dict[str, object]:
    return people


@app.post("/seam/sql")
async def sql(query: str = Body(embed=True)) -> list[list[str | None]]:
    async with db.engine.begin() as connection:
        result = await connection.execute(text(query))
        if not result.returns_rows:
            return []
        return [[None if value is None else str(value) for value in row] for row in result]


async def make_class() -> None:
    from database.models.course import Course
    from database.models.course_activity import CourseActivity
    from database.models.course_enrollment import CourseEnrollment
    from database.models.user import User
    from database.models.workspace import Workspace
    from database.models.workspace_subscription import WorkspaceSubscription

    async with db.session() as session:
        ada = await User(email="ada@example.edu").create(session)
        ben = await User(email="ben@example.edu", platform_admin=True).create(session)
        course = await Course(name="Seam", description="").create(session)
        activity = await CourseActivity(name="Seam", peer_to_peer=True, course_id=course.id).create(session)
        for person in (ada, ben):
            await CourseEnrollment(user_id=person.id, course_id=course.id).create(session)
        workspace = await Workspace(name="Seam", user_id=ada.id, activity_id=activity.id, shared=True).create(session)
        for person in (ada, ben):
            await WorkspaceSubscription(user_id=person.id, workspace_id=workspace.id).create(session)
        people.update(workspace=str(workspace.id), ada=create_access_token(ada.id), ben=create_access_token(ben.id))


@asynccontextmanager
async def lifespan(application):
    db.connect()
    async with db.engine.begin() as connection:
        await connection.run_sync(SQLModel.metadata.create_all)
    if not KEEP:
        await make_class()
    async with inner(application):
        yield


app.router.lifespan_context = lifespan
# Before the route that answers every other path with the frontend.
app.router.routes[:] = sorted(app.router.routes, key=lambda route: not getattr(route, "path", "").startswith("/seam"))
uvicorn.run(app, host="127.0.0.1", port=int(os.environ["SEAM_BACKEND_PORT"]), log_level="warning")
