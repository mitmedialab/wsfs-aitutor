"""What the server does with a token it will not accept.

These are here because a 401 is not one thing. A request with no token, a
request with an expired one, a refresh cookie that has aged out and a refresh
cookie left behind by a logout somewhere else all end in the same status code,
and telling them apart is the whole of diagnosing a client that has quietly
stopped being able to renew anything. Each case below pins both the refusal
and the reason it gives.
"""

from conftest import TestClient, TestSession, TestStudent
from routes.__tests__.fixture import get_url_to_route_method
from database.sqlmodel_utils.management import create_tables_for_models
from database.models.user import User
from routes.auth import (
    get_access_token,
    log_out,
    get_refresh_token,
    create_access_token,
    router,
    user_id_in_token_key,
)
from routes.auth import router as auth_router
from routes.user import router as user_router, get_info
from utils.jwt import create_token

from fastapi import status

from datetime import timedelta
import logging

access_token_endpoint = get_url_to_route_method(router, get_access_token)
logout_endpoint = get_url_to_route_method(auth_router, log_out)
user_info_endpoint = get_url_to_route_method(user_router, get_info)


def carrying(refresh_token: str):
    """A request made by a browser holding this refresh cookie."""
    return {"Cookie": f"refresh_token={refresh_token}"}


def bearing(access_token: str):
    return {"Authorization": f"Bearer {access_token}"}


async def test_a_live_session_is_renewed(
    test_client: TestClient,
    test_session: TestSession,
    test_student: TestStudent,
):
    await create_tables_for_models(test_session, User)

    response = await test_client.get(
        access_token_endpoint,
        headers=carrying(
            get_refresh_token(test_student.id, test_student.refresh_token_version)
        ),
    )

    assert response.status_code == status.HTTP_200_OK

    renewal = response.json()
    assert renewal["expiration_milliseconds"] > 0

    # The token it hands back is one the rest of the API accepts, which is the
    # only thing that makes renewing worth doing.
    followup = await test_client.get(
        user_info_endpoint, headers=bearing(renewal["access_token"])
    )
    assert followup.status_code == status.HTTP_200_OK


async def test_logging_out_stops_every_device_renewing(
    test_client: TestClient,
    test_session: TestSession,
    test_student: TestStudent,
    caplog,
):
    """The case a client cannot tell you it is in.

    `log_out` bumps the user's refresh token version, and the version is not
    per-device -- so a tab that was not the one that logged out keeps an
    access token that still looks fine to it, and finds every renewal refused
    from then on. A client that treats that as a temporary failure retries
    for ever; this is the refusal it has to recognize as final.
    """
    await create_tables_for_models(test_session, User)

    elsewhere = get_refresh_token(
        test_student.id, test_student.refresh_token_version
    )

    # It works right up until the moment somebody logs out.
    before = await test_client.get(
        access_token_endpoint, headers=carrying(elsewhere)
    )
    assert before.status_code == status.HTTP_200_OK

    logout = await test_client.post(
        logout_endpoint, headers=bearing(create_access_token(test_student.id))
    )
    assert logout.status_code == status.HTTP_200_OK

    with caplog.at_level(logging.WARNING, logger="routes.auth"):
        after = await test_client.get(
            access_token_endpoint, headers=carrying(elsewhere)
        )

    assert after.status_code == status.HTTP_401_UNAUTHORIZED
    assert "logged out elsewhere" in caplog.text


async def test_a_refresh_cookie_that_has_aged_out_is_refused(
    test_client: TestClient,
    test_session: TestSession,
    test_student: TestStudent,
    caplog,
):
    await create_tables_for_models(test_session, User)

    expired_token = create_token(
        {
            user_id_in_token_key: str(test_student.id),
            "version": test_student.refresh_token_version,
        },
        timedelta(days=-1),
    )

    with caplog.at_level(logging.WARNING, logger="routes.auth"):
        response = await test_client.get(
            access_token_endpoint, headers=carrying(expired_token)
        )

    assert response.status_code == status.HTTP_401_UNAUTHORIZED
    assert "refresh cookie expired" in caplog.text


async def test_a_missing_refresh_cookie_is_refused(
    test_client: TestClient,
    caplog,
):
    with caplog.at_level(logging.WARNING, logger="routes.auth"):
        response = await test_client.get(access_token_endpoint)

    assert response.status_code == status.HTTP_401_UNAUTHORIZED
    assert "no refresh cookie" in caplog.text


async def test_each_kind_of_bad_access_token_says_which_it_was(
    test_client: TestClient,
    test_session: TestSession,
    test_student: TestStudent,
    caplog,
):
    """The three refusals that used to be indistinguishable in the log.

    `Bearer undefined` is in here because a client that sends the string
    `undefined` for a token it does not have is not the same fault as one
    whose token ran out, and for a long time neither could be seen.
    """
    await create_tables_for_models(test_session, User)

    expired_token = create_token(
        {user_id_in_token_key: str(test_student.id)}, timedelta(minutes=-1)
    )

    cases = [
        ({}, "no bearer token"),
        ({"Authorization": "Bearer undefined"}, "access token rejected"),
        (bearing(expired_token), "access token expired"),
        (
            bearing(create_token({}, timedelta(minutes=5))),
            "token carries no subject",
        ),
        # The refresh cookie's token, copied into the header: it is signed
        # with the same key and names the same user, and would otherwise be a
        # week-long bearer token that logging out does not end.
        (
            bearing(get_refresh_token(test_student.id, test_student.refresh_token_version)),
            "a refresh token sent as an access token",
        ),
    ]

    for headers, reason in cases:
        caplog.clear()
        with caplog.at_level(logging.WARNING, logger="routes.dependencies"):
            response = await test_client.get(user_info_endpoint, headers=headers)

        assert response.status_code == status.HTTP_401_UNAUTHORIZED, reason
        assert reason in caplog.text
        assert user_info_endpoint in caplog.text
