"""How this backend asks the documents' host for something, and what a browser
shows it (`wsfs/host.py`)."""

from __future__ import annotations

import hashlib
import hmac
import json
from base64 import urlsafe_b64decode
from collections.abc import Callable
from uuid import UUID, uuid4

import httpx
import pytest

from wsfs.host import (
    Errands,
    HandedIn,
    Host,
    HostAway,
    IHost,
    PlacedEdit,
    StoredDocument,
    is_the_host,
    name_room,
    read_room,
    read_secret,
    sign_token,
)

ROOM = name_room(UUID(int=1), UUID(int=2))

Answer = Callable[[httpx.Request], httpx.Response]


def _host(answer: Answer) -> Host:
    return Host("http://host:1234", "made-up", transport=httpx.MockTransport(answer))


async def test_what_is_asked() -> None:
    """As `hocuspocus/src/server.ts` has it. Nothing else is asked of the host:
    it comes for what waits, and asks this backend what a write changes."""
    asked: list[tuple[str, dict[str, object]]] = []

    def answer(request: httpx.Request) -> httpx.Response:
        assert request.method == "POST" and request.headers["Authorization"] == "Bearer made-up"
        asked.append((request.url.path, json.loads(request.content)))
        return httpx.Response(200, json={})

    host, somebody = _host(answer), uuid4()
    await host.pull(ROOM)
    await host.close(ROOM, somebody)
    await host.close(ROOM, None)
    assert asked == [
        (f"/documents/{ROOM}/pull", {}),
        (f"/documents/{ROOM}/close", {"user": str(somebody)}),
        (f"/documents/{ROOM}/close", {"user": None}),
    ]
    assert not hasattr(host, "read") and not hasattr(host, "edit")


@pytest.mark.parametrize("status", [401, 404, 409, 500, 503])
async def test_anything_but_a_yes_is_that_it_is_away(status: int) -> None:
    host = _host(lambda _: httpx.Response(status, text="no"))
    with pytest.raises(HostAway):
        await host.pull(ROOM)


@pytest.mark.parametrize("problem", [httpx.ConnectError("refused"), httpx.ReadTimeout("slow"), httpx.ReadError("cut")])
async def test_not_being_reached_is_that_it_is_away(problem: Exception) -> None:
    def fail(_: httpx.Request) -> httpx.Response:
        raise problem

    with pytest.raises(HostAway):
        await _host(fail).pull(ROOM)


async def test_closing_is_tried_again_and_coming_for_something_is_not() -> None:
    """The host asks what is waiting for it, and who may be there it never asks."""
    tried: list[str] = []

    def fail_twice(request: httpx.Request) -> httpx.Response:
        tried.append(request.url.path.rsplit("/", 1)[1])
        return httpx.Response(200 if tried.count("close") > 2 else 503, json={})

    host: IHost = _host(fail_twice)
    errands = Errands(host, pauses=(0, 0, 0))
    errands.pull(ROOM)
    errands.close(ROOM, uuid4())
    await errands.wait_until_done()
    assert sorted(tried) == ["close", "close", "close", "pull"]


def test_a_room_s_name_is_read_as_it_was_made() -> None:
    entry, document = uuid4(), uuid4()
    assert read_room(name_room(entry, document)) == (entry, document)
    for wrong in ("", f"{entry}", f"{entry}-", f"{entry}_{document}", f"{entry}-{document}-", name_room(entry, document).upper()):
        with pytest.raises(ValueError):
            _ = read_room(wrong)


def test_a_token_says_who_may_do_what_where_and_is_signed() -> None:
    somebody = uuid4()
    said, signature = sign_token(ROOM, somebody, writable=False).split(".")

    def decode(text: str) -> bytes:
        return urlsafe_b64decode(text + "=" * (-len(text) % 4))

    says = json.loads(decode(said))
    assert says.pop("exp") > 0
    assert says == {"room": ROOM, "user": str(somebody), "write": False}
    assert decode(signature) == hmac.digest(read_secret().encode(), said.encode(), hashlib.sha256)


def test_the_host_is_known_by_the_secret() -> None:
    assert is_the_host(f"Bearer {read_secret()}")
    for wrong in (None, "", "Bearer ", read_secret(), f"Bearer {read_secret()}x", "Bearer é"):
        assert not is_the_host(wrong)


def test_nothing_starts_without_a_secret(monkeypatch: pytest.MonkeyPatch) -> None:
    for unset in (None, ""):
        if unset is None:
            monkeypatch.delenv("HOCUSPOCUS_SECRET")
        else:
            monkeypatch.setenv("HOCUSPOCUS_SECRET", unset)
        with pytest.raises(RuntimeError, match="HOCUSPOCUS_SECRET"):
            _ = read_secret()
