from conftest import TestClient, TestSession
from routes.__tests__.fixture import get_url_to_route_method, add_user_and_get_auth_header
from database.sqlmodel_utils.management import create_tables_for_models
from database.models.user import User
from routes.user import router, get_info, UserInfo, RoleType
from utils.base58 import encode_uuid

from fastapi import status

from uuid import uuid4
from typing import List

endpoint = get_url_to_route_method(router, get_info)


async def test_user_authorization(
        test_client: TestClient,
        test_session: TestSession,
):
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

    roles: List[RoleType] = ['student', 'admin', 'instructor', 'assistant']

    for role in roles:
        user, header = await add_user_and_get_auth_header(test_session, uuid4().hex, role)

        response = await test_client.get(endpoint, headers=header)

        assert response.status_code == status.HTTP_200_OK

        expected = UserInfo.Response(
            email=user.email,
            role=role,
            encoded_id=encode_uuid(user.id),
        )

        assert response.json() == expected.model_dump()

        await user.delete(test_session)
