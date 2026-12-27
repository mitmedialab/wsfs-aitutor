"""A big request body is read only for somebody signed in (`utils/big_bodies.py`).

Asked of the app itself. Each test counts the pieces of a body that were
taken, since taking them is the harm.

And which routes may be sent one at all, which is Caddy's to refuse
(`backend/Caddyfile`): every route with a body is either under its `@work`,
which takes 70 MB, or named here as a form, which 2 MB is plenty for.
"""

from __future__ import annotations

import re
from datetime import timedelta
from fnmatch import fnmatch
from pathlib import Path
from uuid import uuid4

import pytest

from conftest import TestClient
from routes.__tests__.guest_links import every_route
from routes.auth import create_access_token, version_in_token_key, user_id_in_token_key
from utils.big_bodies import STRANGERS_MAY_SEND
from utils.jwt import create_token
from wsfs.host import read_secret

SOMEBODY = uuid4()
INITIALIZE = "/wsfs/workspaces/00000000-0000-4000-8000-000000000001/initialize"
REDEEM = "/workspace/guest-link/redeem"
STRANGERS = {
    "nobody": {},
    "a made-up token": {"Authorization": "Bearer made-up"},
    "a token that ran out": {
        "Authorization": f"Bearer {create_token({user_id_in_token_key: str(SOMEBODY)}, timedelta(minutes=-1))}"
    },
    "a refresh token": {
        "Authorization": f"Bearer {create_token({user_id_in_token_key: str(SOMEBODY), version_in_token_key: 0})}"
    },
}


async def post(
    client: TestClient, headers: dict[str, str], size: int, *, path: str, sized: bool = True, method: str = "POST"
):
    """The status, and how many of the body's 1 KB pieces were read."""
    taken = 0

    async def pieces():
        nonlocal taken
        for _ in range(size // 1024):
            taken += 1
            yield b" " * 1024

    sent = {"Content-Type": "application/json", **headers, **({"Content-Length": str(size)} if sized else {})}
    response = await client.request(method, path, content=pieces(), headers=sent)
    return response.status_code, taken


@pytest.mark.parametrize("who", STRANGERS)
@pytest.mark.parametrize("path", [REDEEM, INITIALIZE])
async def test_a_strangers_big_body_is_not_read(test_client: TestClient, who: str, path: str):
    assert await post(test_client, STRANGERS[who], 2 * STRANGERS_MAY_SEND, path=path) == (401, 0)


async def test_the_documents_host_may_send_a_big_document(test_client: TestClient):
    path = f"/internal/documents/{uuid4()}/{uuid4()}"
    host = {"Authorization": f"Bearer {read_secret()}"}
    assert (await post(test_client, host, 2 * STRANGERS_MAY_SEND, path=path, method="PUT"))[0] == 422
    guessed = {"Authorization": f"Bearer {read_secret()}x"}
    assert await post(test_client, guessed, 2 * STRANGERS_MAY_SEND, path=path, method="PUT") == (401, 0)


async def test_nor_is_one_that_does_not_say_its_size(test_client: TestClient):
    assert await post(test_client, {}, 4096, path=REDEEM, sized=False) == (401, 0)


async def test_everybody_elses_is(test_client: TestClient):
    # Made here: made as this file is read, it had run out by now in a slow run of every test.
    signed_in = {"Authorization": f"Bearer {create_access_token(SOMEBODY)}"}
    small = await post(test_client, {}, 4096, path=REDEEM)
    big = await post(test_client, signed_in, 2 * STRANGERS_MAY_SEND, path=INITIALIZE)
    # Both read whole, and then refused for what they say: blank is not JSON.
    assert (small, big) == ((422, 4), (422, 2 * STRANGERS_MAY_SEND // 1024))


FORMS = {
    "/admin/activity/associate",
    "/admin/activity/block",
    "/admin/activity/block/batch",
    "/admin/activity/clone",
    "/admin/activity/create",
    "/admin/agent/token",
    "/admin/agent/token/revoke",
    "/admin/course/create",
    "/admin/lti/context",
    "/admin/lti/platform",
    "/admin/tutor/instructions/preview",
    "/admin/user/create",
    "/admin/user/enroll",
    "/admin/workspace/config",
    "/login/agent",
    "/login/logout",
    "/lti/launch",
    "/lti/login",
    "/workspace/guest-link",
    "/workspace/guest-link/redeem",
    "/workspace/set-readonly",
    "/workspace/share",
    "/workspace/subscribe",
}
"""Routes whose body is ids, names and settings: under 2 MB whatever is asked."""


def test_every_route_with_a_body_is_a_form_or_has_room_for_files():
    caddyfile = (Path(__file__).parents[2] / "Caddyfile").read_text()
    work, everything_else = (
        re.search(rf"^\s*@{matcher} (.+)$", caddyfile, re.MULTILINE) for matcher in ("work path", "forms not path")
    )
    assert work and everything_else and work[1] == everything_else[1]

    # The documents' host asks this backend itself, and not by way of Caddy.
    with_a_body = {
        path
        for method, path, _ in every_route()
        if method in ("POST", "PUT", "PATCH") and not path.startswith("/internal/")
    }
    has_room = {path for path in with_a_body if any(fnmatch(path, pattern) for pattern in work[1].split())}
    assert with_a_body - has_room == FORMS
