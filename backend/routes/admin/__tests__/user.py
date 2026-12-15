"""Making users from the admin page: an email is stored lowercased, and
making a user that exists answers the one there is.

Who may be made a platform admin is in `routes/__tests__/roles.py`
(`test_a_platform_admin_is_made_only_when_asked_for`).
"""

from conftest import TestAdminHeader, TestClient, TestSession
from database.models.user import User
from database.sqlmodel_utils.management import create_tables_for_models
from utils.base58 import encode_uuid

from fastapi import status
from pytest import mark
from sqlmodel import select

from uuid import uuid4


async def create(client: TestClient, header: TestAdminHeader, email: str):
    return await client.post("/admin/user/create", headers=[header], json={"email": email})


async def test_a_new_users_email_is_stored_lowercased(
    test_client: TestClient,
    test_session: TestSession,
    test_admin_header: TestAdminHeader,
):
    await create_tables_for_models(test_session, User)
    lowered = f"new-{uuid4().hex[:8]}@example.edu"

    response = await create(test_client, test_admin_header, lowered.upper())

    assert response.status_code == status.HTTP_200_OK
    made = (await test_session.exec(select(User).where(User.email == lowered))).one()
    assert response.json() == {"id": encode_uuid(made.id)}


async def test_making_a_user_that_exists_answers_the_one_there_is(
    test_client: TestClient,
    test_session: TestSession,
    test_admin_header: TestAdminHeader,
):
    await create_tables_for_models(test_session, User)
    email = f"twice-{uuid4().hex[:8]}@example.edu"

    first = await create(test_client, test_admin_header, email)
    second = await create(test_client, test_admin_header, email)

    assert first.status_code == second.status_code == status.HTTP_200_OK
    assert first.json() == second.json()


@mark.xfail(
    strict=True,
    reason="create_user looks the user up by the email as given but stores it "
    "lowercased, so the second request misses and its insert hits the unique email",
)
async def test_creating_a_user_twice_with_capitals_finds_the_first(
    test_client: TestClient,
    test_session: TestSession,
    test_admin_header: TestAdminHeader,
):
    await create_tables_for_models(test_session, User)
    email = f"Capitals-{uuid4().hex[:8]}@Example.edu"

    first = await create(test_client, test_admin_header, email)
    second = await create(test_client, test_admin_header, email)

    assert first.status_code == second.status_code == status.HTTP_200_OK
    assert first.json() == second.json()
