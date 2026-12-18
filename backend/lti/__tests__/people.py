"""Two at once: a class clicking a new link together, one person clicking
twice, or two processes starting. Each pair runs in two sessions of its own, concurrently, as
two requests would; what they make must be made once.
"""

from __future__ import annotations

import asyncio
import uuid

import pytest
from sqlalchemy import delete
from sqlmodel import col, select

from conftest import TestCourse, TestSession
from database.models.course import Course
from database.models.course_enrollment import CourseEnrollment
from database.models.user import User
from database.root import Database
from database.sqlmodel_utils.management import create_tables_for_models
from lti.keys import tool_private_pem
from lti.launch import Launch
from lti.models import TABLES, LtiContext, LtiPerson, LtiPlatform, LtiToolKey
from lti.people import context, enroll, person


@pytest.fixture
async def platform(test_session: TestSession) -> LtiPlatform:
    await create_tables_for_models(test_session, User, Course, CourseEnrollment, *TABLES)
    suffix = uuid.uuid4().hex[:8]
    row = LtiPlatform(
        name="Example LMS",
        issuer=f"https://lms-{suffix}.example.edu",
        client_id="client-1",
        auth_url="https://lms.example.edu/auth",
        jwks_url="https://lms.example.edu/jwks",
    )
    test_session.add(row)
    await test_session.commit()
    return row


def _launch(**changes) -> Launch:
    fields = dict(
        sub=f"lms-user-{uuid.uuid4().hex[:8]}",
        deployment_id="deployment-1",
        roles=[],
        resource_link_id="link-1",
        target_link_uri="https://tool.example.org/lti/launch",
        context_id=f"course-{uuid.uuid4().hex[:8]}",
        context_title="Intro to Programming",
    )
    return Launch(**{**fields, **changes})


async def _twice(test_db: Database, platform_id, act):
    """`act(session, platform)` in two sessions at once."""

    async def one():
        async with test_db.session() as session:
            platform = await session.get(LtiPlatform, platform_id)
            return await act(session, platform)

    return await asyncio.gather(one(), one())


@pytest.mark.parametrize("trust_email", [False, True])
async def test_a_first_launch_twice_at_once_makes_one_account(
    test_db: Database, test_session: TestSession, platform: LtiPlatform, trust_email: bool
):
    platform.trust_email = trust_email
    test_session.add(platform)
    await test_session.commit()
    launch = _launch(email=f"ada-{uuid.uuid4().hex[:8]}@example.edu")
    users = await _twice(test_db, platform.id, lambda s, p: person(s, p, launch))
    assert users[0].id == users[1].id
    links = (await test_session.exec(select(LtiPerson).where(col(LtiPerson.sub) == launch.sub))).all()
    assert [link.user_id for link in links] == [users[0].id]


async def test_a_course_launched_from_twice_at_once_is_remembered_once(
    test_db: Database, test_session: TestSession, platform: LtiPlatform
):
    launch = _launch()
    contexts = await _twice(test_db, platform.id, lambda s, p: context(s, p, launch))
    assert contexts[0] is not None and contexts[1] is not None and contexts[0].id == contexts[1].id
    rows = (
        await test_session.exec(select(LtiContext).where(col(LtiContext.context_id) == launch.context_id))
    ).all()
    assert len(rows) == 1


async def test_enrolling_twice_at_once_enrolls_once(
    test_db: Database, test_session: TestSession, platform: LtiPlatform, test_course: TestCourse
):
    course_id = test_course.id
    user = await User(email=f"grace-{uuid.uuid4().hex[:8]}@example.edu").create(test_session)
    user_id = user.id

    async def act(session, _platform):
        user = await session.get(User, user_id)
        await enroll(session, user, course_id)

    await _twice(test_db, platform.id, act)
    rows = (
        await test_session.exec(select(CourseEnrollment).where(col(CourseEnrollment.user_id) == user_id))
    ).all()
    assert len(rows) == 1


async def test_the_tools_key_is_made_once_by_two_at_once(test_db: Database, test_session: TestSession):
    await create_tables_for_models(test_session, *TABLES)
    await test_session.exec(delete(LtiToolKey))
    await test_session.commit()

    async def one():
        async with test_db.session() as session:
            return await tool_private_pem(session)

    first, second = await asyncio.gather(one(), one())
    assert first == second
    assert len((await test_session.exec(select(LtiToolKey))).all()) == 1
