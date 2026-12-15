"""Which generation of rooms this deployment's are, and starting a new one.

A ROOM'S TEXT HAS IDENTITIES. Yjs records who inserted every character, so
two documents that say the same words, built separately, are different
documents: merging them says everything twice. A room made anew from its
stored file is such a separate document. Browsers keep their own copy of each
room they have opened (IndexedDB), and merge it in when the file opens again.

So the rooms carry a generation (`wsfs_rooms_generation`, one row). Browsers
are told it with the service (`GET /collaboration/token`) and drop copies made
under any other. `reset` is the one thing that starts a new generation, and it
forgets every room in the same transaction, so the two can't come apart.

BEFORE A RESET, `check`. A room can hold typing its file never got: a tab
that crashed before it saved. Opening the file under the old service stores
it, and only there: after a reset the room is made anew from the stored file,
and the typing is gone. `check` lists those files, reading every room from
the service `COLLABORATION` names now.

RUN `reset` WITH THE BACKEND STOPPED. The keeper keeps what it knows about
each room in memory (`Keeper._known`); a backend running through a reset
would go on believing in rooms the database has forgotten. The procedure
around it is in COLLABORATION.md, "Changing service":

    python -m wsfs.collaboration.generation check   # old settings
    python -m wsfs.collaboration.generation reset
"""

from __future__ import annotations

import asyncio
import sys
import uuid
from collections.abc import Iterable
from typing import TYPE_CHECKING

from sqlalchemy import delete
from sqlalchemy.dialects.postgresql import insert
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from ..models import LocalRoom, Room, RoomsGeneration
from ..rooms import standing_of

if TYPE_CHECKING:
    from ..keeper import Files
    from .protocol import ICollaboration


async def current(session: AsyncSession) -> str:
    """This deployment's generation: empty until the first `reset`, and made on
    first asking if the row is missing (a database built from the models rather
    than by the migration). Empty means browsers' copies keep the names they
    had before generations existed.

    Asked on every page load, so it only writes when there is nothing to read.
    """
    held = (await session.exec(select(RoomsGeneration.generation))).first()
    if held is not None:
        return held
    await session.exec(
        insert(RoomsGeneration)
        .values(id=1, generation="")
        .on_conflict_do_nothing(index_elements=["id"])
    )
    held = (await session.exec(select(RoomsGeneration.generation))).one()
    await session.commit()
    return held


async def reset(session: AsyncSession) -> tuple[str, int, int]:
    """Forget every room, in every service, and start a new generation.

    Answers the new generation and how many rooms were forgotten (`wsfs_rooms`,
    `wsfs_local_rooms`). Nothing in any service is touched: its rooms are
    simply never asked for again, since the next open makes a room afresh.
    """
    forgotten = (await session.exec(delete(Room))).rowcount
    local = (await session.exec(delete(LocalRoom))).rowcount
    fresh = str(uuid.uuid4())
    await session.exec(
        insert(RoomsGeneration)
        .values(id=1, generation=fresh)
        .on_conflict_do_update(index_elements=["id"], set_={"generation": fresh})
    )
    await session.commit()
    return fresh, forgotten, local


async def unsaved(
    collaboration: ICollaboration, files: Files, rooms: Iterable[tuple[str, str]]
) -> list[str]:
    """The rooms holding text no stored version of their file has: what a reset
    would lose. Each room is given with its base, the stored write its text
    descends from.

    A room that says what its file says now loses nothing, and nor does one
    still saying what its base says: its file moved on while nobody had it
    open, and the new room is made from where it moved to. A file that is
    gone, or is not text, has nothing to keep.
    """
    found: list[str] = []
    for entry, base in rooms:
        file = await files.now(entry)
        if file is None:
            continue
        text = standing_of(await collaboration.document(entry), base).text
        if text != file.text and text != await files.at(entry, base):
            found.append(entry)
    return found


async def _seeded(session: AsyncSession) -> list[tuple[str, str]]:
    """Every room somebody filled, with its base. One never filled holds
    nothing to lose: it is filled before anyone can type into it."""
    held = await session.exec(
        select(Room.entry_id, Room.base).where(col(Room.base).is_not(None))
    )
    return [(str(entry), str(base)) for entry, base in held]


async def _main(argv: list[str]) -> int:
    from database.root import db

    if argv == ["check"]:
        from ..keeper import WsfsFiles
        from ..service import Workspaces
        from . import from_environment

        async with db.session() as session:
            rooms = await _seeded(session)
        found = await unsaved(from_environment(db), WsfsFiles(Workspaces(), db), rooms)
        for entry in found:
            print(entry)
        print(
            f"{len(found)} of {len(rooms)} rooms hold typing their files never got"
            + (": open each once, under these settings, before a reset" if found else ""),
            file=sys.stderr,
        )
        return 1 if found else 0
    if argv == ["reset"]:
        async with db.session() as session:
            fresh, forgotten, local = await reset(session)
        print(f"forgot {forgotten} rooms ({local} kept by `none`); rooms generation is now {fresh}")
        return 0
    print("usage: python -m wsfs.collaboration.generation check|reset", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(asyncio.run(_main(sys.argv[1:])))
