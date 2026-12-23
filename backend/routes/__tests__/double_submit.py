"""A double click, or two tabs, make one membership, never two (audit finding D7).

Before migration 0002 nothing made (workspace, user), (user, course) or a block
unique, so two requests at once stored two rows, and every later open of the
workspace answered 500.
"""

import asyncio
import uuid

from fastapi import status
from sqlmodel import func, select

from conftest import TestClient, TestSession
from database.models.course_activity import ActivityUserAccessBlock
from database.models.course_enrollment import CourseEnrollment
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from routes.__tests__.filesystems import someone, tables, work_of
from routes.__tests__.fixture import add_user_and_get_auth_header
from routes.__tests__.roles import course_with_events
from routes.__tests__.workspace_share import share
from utils.base58 import encode_uuid


async def test_joining_twice_at_once_joins_once(test_client: TestClient, test_session: TestSession):
    await tables(test_session)
    course, [event] = await course_with_events(test_session, -1, peer_to_peer=True)
    student, students = await someone(test_session, (course, "student"))
    classmate, classmates = await someone(test_session, (course, "student"))
    work = await work_of(test_session, student, event)
    await share(test_client, students, encode_uuid(work.id))

    answers = await asyncio.gather(
        *(
            test_client.post("/workspace/subscribe", headers=classmates, json={"workspace_id": encode_uuid(work.id)})
            for _ in range(4)
        )
    )
    assert [answer.status_code for answer in answers] == [status.HTTP_200_OK] * 4
    assert len({answer.json()["private"] for answer in answers}) == 1
    count = (
        await test_session.exec(
            select(func.count())
            .select_from(WorkspaceSubscription)
            .where(WorkspaceSubscription.workspace_id == work.id, WorkspaceSubscription.user_id == classmate.id)
        )
    ).one()
    assert count == 1
    reopened = await test_client.get("/workspace/", headers=classmates, params={"workspace_id": encode_uuid(work.id)})
    assert reopened.status_code == status.HTTP_200_OK, reopened.text


async def test_enrolling_twice_at_once_enrolls_once_with_the_last_role(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    course, _ = await course_with_events(test_session, -1)
    person, _ = await someone(test_session)
    _, admin = await add_user_and_get_auth_header(test_session, f"admin-{uuid.uuid4().hex}@example.org", True)

    body = {"user_id": encode_uuid(person.id), "course_id": encode_uuid(course.id), "role": "assistant"}
    answers = await asyncio.gather(*(test_client.post("/admin/user/enroll", headers=admin, json=body) for _ in range(4)))
    assert [answer.status_code for answer in answers] == [status.HTTP_200_OK] * 4
    again = await test_client.post("/admin/user/enroll", headers=admin, json={**body, "role": "instructor"})
    assert again.status_code == status.HTTP_200_OK

    roles = (
        await test_session.exec(
            select(CourseEnrollment.role).where(
                CourseEnrollment.user_id == person.id, CourseEnrollment.course_id == course.id
            )
        )
    ).all()
    assert roles == ["instructor"]


async def test_blocking_twice_then_lifting_leaves_no_block(test_client: TestClient, test_session: TestSession):
    await tables(test_session)
    await create_tables_for_models(test_session, ActivityUserAccessBlock)
    course, [event] = await course_with_events(test_session, -1)
    student, _ = await someone(test_session, (course, "student"))
    _, staff = await someone(test_session, (course, "instructor"))

    block = {"activity_id": encode_uuid(event.id), "type": "user", "value": encode_uuid(student.id)}
    for _ in range(2):
        added = await test_client.post("/admin/activity/block", headers=staff, json={**block, "action": "add"})
        assert added.status_code == status.HTTP_200_OK, added.text
    lifted = await test_client.post("/admin/activity/block", headers=staff, json={**block, "action": "remove"})
    assert lifted.status_code == status.HTTP_200_OK, lifted.text
    left = (
        await test_session.exec(
            select(func.count()).select_from(ActivityUserAccessBlock).where(ActivityUserAccessBlock.activity_id == event.id)
        )
    ).one()
    assert left == 0


async def _while_another_insert_is_uncommitted(statement, then, wait: float = 0.3):
    """Run `then()` while another connection holds an UNCOMMITTED insert
    of the same (unique) row, and commit that insert half-way through: the
    shape of two requests racing, made deterministic. Check-then-insert sees
    nothing, inserts, waits on the other's row and then meets the unique
    index (a 500); ON CONFLICT waits and then does nothing."""
    from database.root import db

    async with db.engine.connect() as other:
        await other.execute(statement)
        task = asyncio.create_task(then())
        await asyncio.sleep(wait)  # `then` is now waiting on the other's row
        await other.commit()
        return await task


async def test_a_launch_racing_an_admins_enrollment_stores_one_and_does_not_fail(test_session: TestSession):
    """`lti.people.enroll` takes an advisory lock the admin route does not,
    so the lock cannot order them: the insert itself must be conflict-safe."""
    from sqlalchemy.dialects.postgresql import insert

    from database.root import db
    from lti.people import enroll

    await tables(test_session)
    course, _ = await course_with_events(test_session, -1)
    person, _ = await someone(test_session)
    admins_row = insert(CourseEnrollment).values(
        id=uuid.uuid4(), user_id=person.id, course_id=course.id, role="assistant"
    )

    async def launch():
        async with db.session() as session:
            await enroll(session, person, course.id)

    await _while_another_insert_is_uncommitted(admins_row, launch)
    rows = (
        await test_session.exec(
            select(CourseEnrollment.role).where(
                CourseEnrollment.user_id == person.id, CourseEnrollment.course_id == course.id
            )
        )
    ).all()
    assert rows == ["assistant"], "the launch keeps the role it found, and adds no second row"


async def test_a_guest_link_redeemed_while_the_person_joins_lets_them_in_once(
    test_client: TestClient, test_session: TestSession
):
    """A join landing first must not turn the redeem into a 500.

    Found while writing this: the race the review named is not reachable
    today. The join's INSERT takes a key-share lock on the workspace row for
    its foreign key, which conflicts with the redeem's `FOR UPDATE`, so the
    two are ordered and the redeem's check sees the committed join (this
    test passes on the check-then-add code too). The redeem's insert is
    ON CONFLICT anyway, so the guarantee no longer rests on that lock."""
    from sqlalchemy.dialects.postgresql import insert

    from routes.__tests__.guest_links import a_session, made, redeem
    from llms.tutor import models as tutor_models

    await tables(test_session)
    await create_tables_for_models(test_session, *tutor_models.TABLES)
    setup = await a_session(test_session)
    secret = await made(test_client, setup.owners, setup.work)
    visitor, visitors = await someone(test_session)
    joined = insert(WorkspaceSubscription).values(
        id=uuid.uuid4(), user_id=visitor.id, workspace_id=setup.work.id, by_guest_link=False
    )

    answer = await _while_another_insert_is_uncommitted(joined, lambda: redeem(test_client, secret, visitors), wait=0.5)
    assert answer.status_code == status.HTTP_200_OK, answer.text
    count = (
        await test_session.exec(
            select(func.count())
            .select_from(WorkspaceSubscription)
            .where(WorkspaceSubscription.workspace_id == setup.work.id, WorkspaceSubscription.user_id == visitor.id)
        )
    ).one()
    assert count == 1
