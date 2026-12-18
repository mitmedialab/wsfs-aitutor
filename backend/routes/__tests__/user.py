"""`/user/info`: who is signed in."""

from conftest import TestClient, TestSession
from routes.__tests__.fixture import get_url_to_route_method, add_user_and_get_auth_header
from database.sqlmodel_utils.management import create_tables_for_models
from database.models.user import User
from routes.user import router, get_info, UserInfo
from utils.base58 import encode_uuid

from fastapi import status

from uuid import uuid4

endpoint = get_url_to_route_method(router, get_info)


async def test_user_authorization(
        test_client: TestClient,
        test_session: TestSession,
):
    """A token outlives its account: the route, not the token check, finds
    the account gone, and answers 400."""
    await create_tables_for_models(test_session, User)

    user, header = await add_user_and_get_auth_header(test_session, uuid4().hex)

    response = await test_client.get(endpoint, headers=header)

    assert response.status_code == status.HTTP_200_OK

    await user.delete(test_session)

    response = await test_client.get(endpoint, headers=header)

    assert response.status_code == status.HTTP_400_BAD_REQUEST


async def test_get_info(
        test_client: TestClient,
        test_session: TestSession,
):
    await create_tables_for_models(test_session, User)

    for platform_admin in (False, True):
        user, header = await add_user_and_get_auth_header(test_session, uuid4().hex, platform_admin)

        response = await test_client.get(endpoint, headers=header)

        assert response.status_code == status.HTTP_200_OK

        expected_info = UserInfo.Response(
            email=user.email,
            platform_admin=platform_admin,
            encoded_id=encode_uuid(user.id),
        )

        assert response.json() == expected_info.model_dump()

        await user.delete(test_session)
