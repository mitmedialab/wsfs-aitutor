"""Make N real users with real sessions and real workspaces.

Everything that can go over HTTP does: `/dev/login` mints the user and a
refresh token, `/login/access_token` exchanges it the way the app does, and
`/workspace/default` makes each person's work as the app's first open of the
activity does, starter files and all. The database is touched for two
things: course enrollment, because nothing exposes it and the open refuses
without it, and joining the shared workspace.

A person has one work in an activity, so the workspace several people
share is a person's of its own: one more user, `loadtest-<run>-host`, whose
work the first SHARED people join.

Every row this makes is named with the run id, so cleanup is exact.
"""

import asyncio
import json
import os
import pathlib
import sys
import uuid

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "backend"))

import httpx  # noqa: E402
from sqlmodel import select, col  # noqa: E402

from database.root import db  # noqa: E402
from database.models.user import User  # noqa: E402
from database.models.course import Course  # noqa: E402
from database.models.course_activity import CourseActivity, ActivitySlug  # noqa: E402
from database.models.course_enrollment import CourseEnrollment  # noqa: E402
from utils.base58 import decode_uuid  # noqa: E402

API = "http://localhost:8001"
RUN = sys.argv[1] if len(sys.argv) > 1 else uuid.uuid4().hex[:8]
CLIENTS = int(sys.argv[2]) if len(sys.argv) > 2 else 50
SHARED = int(sys.argv[3]) if len(sys.argv) > 3 else 3
ACTIVITY = os.environ.get("ACTIVITY", "week-1-python")
"""Which activity the workspaces are made in, by its slug: the development
seed's Python one unless said, since the browser scripts open its main.py."""

email_for = lambda n: f"loadtest-{RUN}-{n}@example.edu"


async def session_for(client: httpx.AsyncClient, email: str) -> str:
    """A user, and an access token, by the routes the app itself uses."""
    minted = await client.get(f"{API}/dev/login", params={"email": email})
    minted.raise_for_status()
    refresh = minted.json()["refresh_token"]

    got = await client.get(
        f"{API}/login/access_token", cookies={"refresh_token": refresh}
    )
    got.raise_for_status()
    return got.json()["access_token"]


async def workspace_for(client: httpx.AsyncClient, token: str) -> uuid.UUID:
    """The person's work in the activity, made by their first open."""
    opened = await client.get(
        f"{API}/workspace/default",
        params={"slug_or_activity_id": ACTIVITY},
        headers={"Authorization": f"Bearer {token}"},
    )
    opened.raise_for_status()
    return decode_uuid(opened.json()["workspace_id"])


async def main() -> None:
    db.connect()

    async with db.session(force_no_expire_on_commit=True) as session:
        course = (
            await session.exec(
                select(Course).where(col(Course.name).contains("Intro to Programming"))
            )
        ).first()
        assert course is not None, "no course to enroll into"
        event = (
            await session.exec(
                select(CourseActivity)
                .join(ActivitySlug, ActivitySlug.activity_id == CourseActivity.id)
                .where(CourseActivity.course_id == course.id, ActivitySlug.slug == ACTIVITY)
            )
        ).first()
        assert event is not None, f"that course has no activity {ACTIVITY!r}"

    async with httpx.AsyncClient(timeout=60) as client:
        people = []
        for n in range(CLIENTS):
            email = email_for(n)
            token = await session_for(client, email)
            people.append({"email": email, "token": token})
        host_email = f"loadtest-{RUN}-host@example.edu"
        host = {"email": host_email, "token": await session_for(client, host_email)}

        # Enrollment is the one thing with no route. Done in one transaction
        # after the users exist, rather than per user.
        async with db.session(force_no_expire_on_commit=True) as session:
            for person in [*people, host]:
                user = (
                    await session.exec(
                        select(User).where(User.email == person["email"])
                    )
                ).one()
                person["user_id"] = str(user.id)
                session.add(
                    CourseEnrollment(user_id=user.id, course_id=course.id)
                )
            await session.commit()

        for person in people:
            person["workspace"] = str(await workspace_for(client, person["token"]))

        # One workspace several people share, for the collaboration scenario:
        # the host's work, which the first SHARED people join.
        shared_ws = await workspace_for(client, host["token"])
        async with db.session(force_no_expire_on_commit=True) as session:
            from database.models.workspace_subscription import WorkspaceSubscription

            for person in people[:SHARED]:
                session.add(
                    WorkspaceSubscription(
                        workspace_id=shared_ws, user_id=uuid.UUID(person["user_id"])
                    )
                )
            await session.commit()

    await db.disconnect()
    print(
        json.dumps(
            {
                "run": RUN,
                "api": API,
                "course": str(course.id),
                "event": str(event.id),
                "shared_workspace": str(shared_ws),
                "shared_by": [p["email"] for p in people[:SHARED]],
                "people": people,
            }
        )
    )


if __name__ == "__main__":
    asyncio.run(main())
