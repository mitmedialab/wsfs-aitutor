"""The models read what they answer from the database every time.

A deployment runs several server processes, and any of them may change a row.
A value one process kept from an earlier request would answer for a row that
another has since changed, so nothing here is kept between requests. Each
test changes a row behind the model's back, as another process would, and
expects the very next read to see it.
"""

import uuid

from sqlmodel import update

from conftest import TestActivity, TestSession, TestWorkspace
from database.models.course_activity import CourseActivity
from database.models.user import User
from database.models.workspace import Workspace


async def test_a_share_made_elsewhere_counts_at_once(test_session: TestSession, test_workspace: TestWorkspace):
    workspace_id = test_workspace.id
    assert not await Workspace.Is_Shared(test_session, workspace_id)

    await test_session.exec(update(Workspace).where(Workspace.id == workspace_id).values(shared=True))  # type: ignore[call-overload]
    await test_session.commit()

    assert await Workspace.Is_Shared(test_session, workspace_id)


async def test_peer_to_peer_turned_on_elsewhere_counts_at_once(
    test_session: TestSession, test_activity: TestActivity
):
    event_id = test_activity.id
    assert not await CourseActivity.Supports_Peer_to_Peer(test_session, event_id)

    await test_session.exec(update(CourseActivity).where(CourseActivity.id == event_id).values(peer_to_peer=True))  # type: ignore[call-overload]
    await test_session.commit()

    assert await CourseActivity.Supports_Peer_to_Peer(test_session, event_id)


async def test_an_email_changed_elsewhere_reads_as_changed(test_session: TestSession):
    user = await User(email=f"before-{uuid.uuid4().hex[:8]}@example.org").create(test_session)
    user_id, after = user.id, f"after-{uuid.uuid4().hex[:8]}@example.org"
    before = await User.Get_Email(test_session, user_id)
    assert before is not None and before.startswith("before-")

    await test_session.exec(update(User).where(User.id == user_id).values(email=after))  # type: ignore[call-overload]
    await test_session.commit()

    assert await User.Get_Email(test_session, user_id) == after
