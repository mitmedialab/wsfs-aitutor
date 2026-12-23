"""What `generation check` finds before a reset: every room holding typing
no stored version of its file has, and nothing else.

No database and no network: the service is the in-process `InMemory`, and a
file is whatever the test says it is. The reset itself, which needs the
database, is in `routes/__tests__/collaboration.py`.
"""

from __future__ import annotations

from pycrdt import Text

from wsfs.collaboration import InMemory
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

    async def older(self, entry: str, version: str, most: int) -> list[str]:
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
