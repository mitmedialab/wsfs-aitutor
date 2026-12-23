"""A page opened under an earlier generation of rooms is told to reload, and
nothing it sends is done (`utils/old_pages.py`, COLLABORATION.md "Changing
service"). A real tab left open through a change of service put its old
document into the new room, and the file said everything twice."""

from __future__ import annotations

import pytest

from conftest import TestClient
from utils import old_pages

# The same in every run: pytest's workers must agree on the tests' names.
FILE = "00000000-0000-7000-8000-0000000000f1"
HERE = "/wsfs/workspaces/00000000-0000-7000-8000-0000000000a1"


@pytest.fixture(autouse=True)
def second_generation(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(old_pages, "serving", "second")


async def status(client: TestClient, method: str, path: str, generation: str | None) -> int:
    headers = {} if generation is None else {old_pages.HEADER: generation}
    return (await client.request(method, path, headers=headers)).status_code


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("POST", f"{HERE}/initialize"),
        ("POST", f"{HERE}/transactions"),
        ("POST", f"{HERE}/rooms/{FILE}/updates"),
        ("GET", f"/collaboration/token?room={FILE}"),
        ("POST", "/collaboration/rooms"),
        ("POST", "/collaboration/rooms/watch"),
    ],
)
async def test_an_old_page_can_touch_no_file_and_no_room(test_client: TestClient, method: str, path: str):
    # The first generation's name is empty: said, and not left out.
    assert await status(test_client, method, path, "first") == 412
    assert await status(test_client, method, path, "") == 412
    # One of this generation, or one that names none, goes on to be signed in.
    assert await status(test_client, method, path, "second") == 401
    assert await status(test_client, method, path, None) == 401


async def test_an_old_page_may_ask_what_it_needs_to_open_again(test_client: TestClient):
    assert await status(test_client, "GET", "/collaboration/token", "first") == 401
    assert await status(test_client, "GET", "/healthz", "first") == 200


async def test_nothing_is_refused_before_a_generation_is_known(test_client: TestClient, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(old_pages, "serving", None)
    assert await status(test_client, "POST", f"{HERE}/initialize", "first") == 401
