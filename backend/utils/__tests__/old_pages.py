"""A page opened under another collaboration service is told to reload, and
nothing it sends is done (`utils/old_pages.py`, COLLABORATION.md "Changing
service")."""

from __future__ import annotations

import pytest

from conftest import TestClient
from utils import old_pages

# The same in every run: pytest's workers must agree on the tests' names.
FILE = "00000000-0000-7000-8000-0000000000f1"
HERE = "/wsfs/workspaces/00000000-0000-7000-8000-0000000000a1"


@pytest.fixture(autouse=True)
def serving_y_sweet(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(old_pages, "serving", "y-sweet")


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
        ("POST", "/collaboration/rooms"),
        ("POST", "/collaboration/rooms/watch"),
    ],
)
async def test_an_old_page_can_touch_no_file_and_no_room(test_client: TestClient, method: str, path: str):
    assert await status(test_client, method, path, "liveblocks") == 412
    # One of this service, or one that names none, goes on to be signed in.
    assert await status(test_client, method, path, "y-sweet") == 401
    assert await status(test_client, method, path, None) == 401


async def test_a_page_of_the_version_before_is_told_to_reload(test_client: TestClient):
    """It says of which generation its rooms are, and its saves are of no document."""
    answer = await test_client.post(f"{HERE}/initialize", headers={"X-Rooms-Generation": ""})
    assert answer.status_code == 412


async def test_an_old_page_may_ask_what_it_needs_to_open_again(test_client: TestClient):
    assert await status(test_client, "GET", "/collaboration/token", "liveblocks") == 401
    assert await status(test_client, "GET", "/healthz", "liveblocks") == 200


async def test_nothing_is_refused_before_a_service_is_known(test_client: TestClient, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(old_pages, "serving", None)
    assert await status(test_client, "POST", f"{HERE}/initialize", "liveblocks") == 401
