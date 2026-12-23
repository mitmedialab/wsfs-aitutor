"""Where Y-Sweet's other names for rooms are kept (`ysweet.Names`): on the row
of each room (`models.Room`)."""

from __future__ import annotations

from typing import final
from uuid import UUID

from sqlalchemy.dialects.postgresql import insert
from sqlmodel import col, select

from database.root import Database
from database.sqlmodel_utils.associations import get_id

from ..models import Room


@final
class RoomNames:
    def __init__(self, database: Database) -> None:
        self._database = database

    async def read(self) -> dict[str, str]:
        """See `ysweet.Names.read`. Once in the life of a process, and nearly
        always nothing."""
        async with self._database.session() as session:
            rows = await session.exec(select(Room.entry_id, Room.other_name).where(col(Room.other_name).is_not(None)))
            return {str(entry): name for entry, name in rows if name is not None}

    async def remember(self, room: str, name: str) -> None:
        """See `ysweet.Names.remember`. A room this host has no row for gets
        one, as a room nobody has filled."""
        async with self._database.session() as session:
            await session.exec(
                insert(Room)
                .values(id=get_id(), entry_id=UUID(room), other_name=name)
                .on_conflict_do_update(index_elements=["entry_id"], set_={"other_name": name})
            )
            await session.commit()
