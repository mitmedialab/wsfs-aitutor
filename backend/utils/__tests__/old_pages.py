"""A page opened under a collaboration service that there was before is told to
reload, and nothing it sends is done (`utils/old_pages.py`)."""

from __future__ import annotations

import pytest

from conftest import TestClient
from utils import old_pages

# The same in every run: pytest's workers must agree on the tests' names.
FILE = "00000000-0000-7000-8000-0000000000f1"
HERE = "/wsfs/workspaces/00000000-0000-7000-8000-0000000000a1"


async def status(client: TestClient, method: str, path: str, service: str | None) -> int:
    headers = {} if service is None else {old_pages.HEADER: service}
    return (await client.request(method, path, headers=headers)).status_code


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("POST", f"{HERE}/initialize"),
        ("POST", f"{HERE}/transactions"),
        ("POST", f"{HERE}/documents/{FILE}"),
        ("GET", f"/collaboration/token?room={FILE}"),
    ],
)
async def test_an_old_page_can_touch_no_file_and_no_room(test_client: TestClient, method: str, path: str):
    assert await status(test_client, method, path, "liveblocks") == 412
    # One of today, or one that names none, goes on to be signed in.
    assert await status(test_client, method, path, old_pages.SERVING) == 401
    assert await status(test_client, method, path, None) == 401


async def test_an_old_page_may_ask_what_it_needs_to_open_again(test_client: TestClient):
    assert await status(test_client, "GET", "/collaboration/token", "liveblocks") == 401
    assert await status(test_client, "GET", "/healthz", "liveblocks") == 200
