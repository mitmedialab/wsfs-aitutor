"""Where Y-Sweet's other names for rooms are kept (`ysweet.Names`):
`models.RoomName`."""

from __future__ import annotations

from typing import final
from uuid import UUID

from sqlalchemy.dialects.postgresql import insert
from sqlmodel import select

from database.root import Database

from ..models import RoomName


@final
class RoomNames:
    def __init__(self, database: Database) -> None:
        self._database = database

    async def read(self) -> dict[str, str]:
        """See `ysweet.Names.read`. Once in the life of a process, and nearly
        always nothing."""
        async with self._database.session() as session:
            rows = await session.exec(select(RoomName.entry_id, RoomName.name))
            return {str(entry): name for entry, name in rows}

    async def remember(self, room: str, name: str) -> None:
        """See `ysweet.Names.remember`."""
        async with self._database.session() as session:
            await session.exec(
                insert(RoomName)
                .values(entry_id=UUID(room), name=name)
                .on_conflict_do_update(index_elements=["entry_id"], set_={"name": name})
            )
            await session.commit()
