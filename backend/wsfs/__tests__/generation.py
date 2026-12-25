"""What `generation check` finds before a reset: every room holding typing
no stored version of its file has, and nothing else.

No database and no network: the service is the in-process `InMemory`, and a
file is whatever the test says it is. The reset itself, which needs the
database, is in `routes/__tests__/collaboration.py`.
"""

from __future__ import annotations

import asyncio

import pytest
from pycrdt import Text

from wsfs.collaboration import InMemory, generation
from wsfs.collaboration.asking import ServiceAway
from wsfs.collaboration.generation import find_unsaved_rooms
from wsfs.room_loss import build_first_update
from wsfs.rooms import CONTENT, StoredFile

FIRST = "print(1)\n"


class _Files:
    """Every file stored first as `v1`, saying FIRST, then as given."""

    def __init__(self, now: dict[str, str]) -> None:
        self._now = now

    async def now(self, entry: str) -> StoredFile | None:
        text = self._now.get(entry)
        return None if text is None else StoredFile(text=text, version="v2")

    async def at(self, entry: str, version: str) -> str | None:
        return FIRST if version == "v1" else None

    async def older(self, entry: str, version: str, most: int) -> list[StoredFile]:
        return []


async def test_only_a_room_holding_typing_no_stored_version_has_is_listed() -> None:
    service = InMemory()
    rooms = ("same", "typed", "written", "both", "gone")
    for entry in rooms:
        await service.create(entry)
        await service.send(entry, build_first_update(FIRST, entry=entry, version="v1"))
    # Tabs typed and crashed before they saved.
    for entry in ("typed", "both"):
        typed_text = service.rooms[entry].get(CONTENT, type=Text)
        typed_text += "print(2)\n"
    files = _Files(
        {
            "same": FIRST,
            "typed": FIRST,
            # Written while nobody had them open: the new room starts from here.
            "written": "print(0)\n",
            "both": "print(0)\n",
            "lost": FIRST,
        }
    )

    at_risk = await find_unsaved_rooms(service, files, [(entry, "v1") for entry in (*rooms, "lost")])

    # A file that is gone has nothing to keep, nor a room the service lost.
    assert at_risk == ["typed", "both"]


class _Busy:
    """A service that takes a moment to answer, and is `refusing` for the
    first so many reads. Counts the most reads it was asked at once."""

    def __init__(self, refusing: int = 0) -> None:
        self._rooms = InMemory()
        self.create, self.send = self._rooms.create, self._rooms.send
        self.refusing = refusing
        self.asked = self.most = 0

    async def document(self, room: str) -> bytes:
        self.asked += 1
        self.most = max(self.most, self.asked)
        try:
            await asyncio.sleep(0.01)
            if self.refusing:
                self.refusing -= 1
                raise ServiceAway("429")
            return await self._rooms.document(room)
        finally:
            self.asked -= 1


async def _with_typing(service: _Busy, count: int) -> list[str]:
    """So many rooms, each with typing its file never got."""
    rooms = [f"room {n}" for n in range(count)]
    for entry in rooms:
        await service.create(entry)
        await service.send(entry, build_first_update("print(2)\n", entry=entry, version="v0"))
    return rooms


async def test_rooms_are_read_several_at_once_and_listed_in_order() -> None:
    """The app is stopped while this runs: one after another, a course's
    thousands of rooms took minutes."""
    service = _Busy()
    rooms = await _with_typing(service, 40)
    at_risk = await find_unsaved_rooms(service, _Files(dict.fromkeys(rooms, FIRST)), [(entry, "v1") for entry in rooms])
    assert at_risk == rooms
    assert 5 <= service.most <= generation.AT_ONCE


async def test_a_service_asked_too_much_is_asked_again(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(generation, "WAITS", (0, 0, 0))
    service = _Busy(refusing=3)
    rooms = await _with_typing(service, 4)
    files = _Files(dict.fromkeys(rooms, FIRST))
    assert await find_unsaved_rooms(service, files, [(entry, "v1") for entry in rooms]) == rooms


async def test_a_service_that_stays_away_is_never_taken_for_nothing_unsaved(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(generation, "WAITS", (0, 0))
    service = _Busy(refusing=1000)
    rooms = await _with_typing(service, 4)
    with pytest.raises(ServiceAway):
        _ = await find_unsaved_rooms(service, _Files(dict.fromkeys(rooms, FIRST)), [(entry, "v1") for entry in rooms])
