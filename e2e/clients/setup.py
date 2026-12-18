"""Make N real users with real sessions and real workspaces.

Everything that can go over HTTP does: `/dev/login` mints the user and a
refresh token, `/login/access_token` exchanges it the way the app does, and
`/workspace/create` makes the workspace through the route the UI calls. The
database is touched for exactly one thing -- course enrollment -- because
nothing exposes it and `create` refuses without it.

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
from database.models.course_event import CourseEvent, CourseEventSlug  # noqa: E402
from database.models.course_enrollment import CourseEnrollment  # noqa: E402
from utils.base58 import encode_uuid, decode_uuid  # noqa: E402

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


async def workspace_for(
    client: httpx.AsyncClient, token: str, event_id: uuid.UUID, name: str
) -> uuid.UUID:
    made = await client.post(
        f"{API}/workspace/create",
        json={"course_event_id": encode_uuid(event_id), "name": name},
        headers={"Authorization": f"Bearer {token}"},
    )
    made.raise_for_status()
    return decode_uuid(made.json()["public"])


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
                select(CourseEvent)
                .join(CourseEventSlug, CourseEventSlug.course_event_id == CourseEvent.id)
                .where(CourseEvent.course_id == course.id, CourseEventSlug.slug == ACTIVITY)
            )
        ).first()
        assert event is not None, f"that course has no activity {ACTIVITY!r}"

    async with httpx.AsyncClient(timeout=60) as client:
        people = []
        for n in range(CLIENTS):
            email = email_for(n)
            token = await session_for(client, email)
            people.append({"email": email, "token": token})

        # Enrollment is the one thing with no route. Done in one transaction
        # after the users exist, rather than per user.
        async with db.session(force_no_expire_on_commit=True) as session:
            for person in people:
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

        for n, person in enumerate(people):
            person["workspace"] = str(
                await workspace_for(
                    client, person["token"], event.id, f"loadtest-{RUN}-own-{n}"
                )
            )

        # One workspace several people share, for the collaboration scenario.
        shared_ws = await workspace_for(
            client, people[0]["token"], event.id, f"loadtest-{RUN}-shared"
        )
        async with db.session(force_no_expire_on_commit=True) as session:
            from database.models.workspace_subscription import WorkspaceSubscription

            for person in people[1:SHARED]:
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
