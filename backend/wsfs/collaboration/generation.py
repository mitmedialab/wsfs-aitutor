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

A START UNDER ANOTHER SERVICE IS REFUSED (`claim`, from the app's lifespan)
while this generation has rooms: the one row also records which service they
are in. So changing `COLLABORATION` and restarting stops with a message,
rather than losing typing or doubling files; after a reset, the next start
claims whatever service it is given.

RUN `reset` WITH THE BACKEND STOPPED. The keeper keeps what it knows about
each room in memory (`Keeper._room_states`); a backend running through a reset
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

from sqlalchemy import delete, exists, or_
from sqlalchemy.dialects.postgresql import insert
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from ..models import LocalRoom, Room, RoomsGeneration
from ..room_loss import clients_of, text_in
from .asking import ServiceAway
from .protocol import UnreadableRoom

if TYPE_CHECKING:
    from ..keeper import Files
    from .protocol import ICollaboration

# How many rooms `check` reads at once: the app is stopped meanwhile, and one
# after another a few thousand take many minutes from a hosted service.
AT_ONCE = 10

# The seconds between one try and the next at a room, for a service that is
# away or was asked too much. Two minutes in all: Liveblocks counts by the minute.
WAITS = (1, 2, 4, 8, 15, 30, 30, 30)


async def current(session: AsyncSession) -> str:
    """This deployment's generation: empty until the first `reset`, and made on
    first asking if the row is missing (a database built from the models rather
    than by the migration). Empty means browsers' copies keep the names they
    had before generations existed.

    Asked on every page load, so it only writes when there is nothing to read.
    """
    generation = (await session.exec(select(RoomsGeneration.generation))).first()
    if generation is not None:
        return generation
    await session.exec(
        insert(RoomsGeneration)
        .values(id=1, generation="")
        .on_conflict_do_nothing(index_elements=["id"])
    )
    generation = (await session.exec(select(RoomsGeneration.generation))).one()
    await session.commit()
    return generation


class ServiceChange(RuntimeError):
    """`COLLABORATION` names another service than this generation's rooms are in."""


async def claim(session: AsyncSession, kind: str) -> None:
    """Start under `kind`, or refuse to.

    The service this generation's rooms are in is the first one a start
    names after a reset. Another one is refused while there are rooms: the
    database would believe in rooms the new service lacks (saves answering
    500, typing lost), and browsers would merge their copies of the old rooms
    into new ones (the text twice). With no rooms there is nothing to
    disagree, and the start claims the new service.
    """
    await session.exec(
        insert(RoomsGeneration)
        .values(id=1, generation="")
        .on_conflict_do_nothing(index_elements=["id"])
    )
    row = (await session.exec(select(RoomsGeneration).with_for_update())).one()
    existing_service = row.service
    if existing_service == kind:
        await session.commit()
        return
    if existing_service is not None and await _any_rooms(session):
        await session.rollback()
        raise ServiceChange(
            f"COLLABORATION={kind}, but this database's rooms are in {existing_service}. "
            "Starting would lose typing, or put files' text in twice. Set "
            f"COLLABORATION={existing_service} again, or change service as "
            "COLLABORATION.md says (\"Changing service\")."
        )
    row.service = kind
    session.add(row)
    await session.commit()


async def _any_rooms(session: AsyncSession) -> bool:
    return bool(
        (
            await session.exec(
                select(or_(exists(select(Room.id)), exists(select(LocalRoom.room))))
            )
        ).one()
    )


async def reset(session: AsyncSession) -> tuple[str, int, int]:
    """Forget every room, in every service, and start a new generation.

    Answers the new generation and how many rooms were forgotten (`wsfs_rooms`,
    `wsfs_local_rooms`). Nothing in any service is touched: its rooms are
    simply never asked for again, since the next open makes a room afresh.
    """
    room_count = (await session.exec(delete(Room))).rowcount
    local = (await session.exec(delete(LocalRoom))).rowcount
    fresh = str(uuid.uuid4())
    # No service yet: the next start claims whichever it is given.
    await session.exec(
        insert(RoomsGeneration)
        .values(id=1, generation=fresh, service=None)
        .on_conflict_do_update(
            index_elements=["id"], set_={"generation": fresh, "service": None}
        )
    )
    await session.commit()
    return fresh, room_count, local


async def find_unsaved_rooms(
    collaboration: ICollaboration, files: Files, rooms: Iterable[tuple[str, str]]
) -> list[str]:
    """The rooms holding text no stored version of their file has: what a reset
    would lose. Each room is given with its base, the stored write its text
    descends from, and they are listed in the order given.

    A room that says what its file says now loses nothing, and nor does one
    still saying what its base says: its file moved on while nobody had it
    open, and the new room is made from where it moved to. A file that is
    gone, or is not text, has nothing to keep; nor has a room nobody ever put
    anything in, which is one the service lost. One the service can't read may
    hold anything, and is listed.

    `ServiceAway` when the service stays away: then nothing is known.
    """
    turns = asyncio.Semaphore(AT_ONCE)

    async def at_risk(entry: str, base: str) -> bool:
        async with turns:
            file = await files.now(entry)
            if file is None:
                return False
            try:
                document = await _read_patiently(collaboration, entry)
            except UnreadableRoom:
                return True
            if not clients_of(document):
                return False
            text = text_in(document)
            return text != file.text and text != await files.at(entry, base)

    rooms = list(rooms)
    found = await asyncio.gather(*(at_risk(entry, base) for entry, base in rooms))
    return [entry for (entry, _), risky in zip(rooms, found, strict=True) if risky]


async def _read_patiently(collaboration: ICollaboration, room: str) -> bytes:
    for wait in WAITS:
        try:
            return await collaboration.document(room)
        except ServiceAway:
            await asyncio.sleep(wait)
    return await collaboration.document(room)


async def _list_seeded_rooms(session: AsyncSession) -> list[tuple[str, str]]:
    """Every room somebody filled, with its base. One never filled holds
    nothing to lose: it is filled before anyone can type into it."""
    rows = await session.exec(
        select(Room.entry_id, Room.base).where(col(Room.base).is_not(None))
    )
    return [(str(entry), str(base)) for entry, base in rows]


async def _main(argv: list[str]) -> int:
    from database.root import db

    if argv == ["check"]:
        from ..keeper import WsfsFiles
        from ..service import Workspaces
        from . import from_environment

        async with db.session() as session:
            rooms = await _list_seeded_rooms(session)
        try:
            at_risk = await find_unsaved_rooms(from_environment(db), WsfsFiles(Workspaces(), db), rooms)
        except ServiceAway as away:
            print(f"The collaboration service can't be asked ({away}). Nothing is known: check again.", file=sys.stderr)
            return 3
        for entry in at_risk:
            print(entry)
        print(
            f"{len(at_risk)} of {len(rooms)} rooms hold typing their files never got"
            + (": open each once, under these settings, before a reset" if at_risk else ""),
            file=sys.stderr,
        )
        return 1 if at_risk else 0
    if argv == ["reset"]:
        async with db.session() as session:
            fresh, room_count, local = await reset(session)
        print(f"forgot {room_count} rooms ({local} kept by `none`); rooms generation is now {fresh}")
        return 0
    print("usage: python -m wsfs.collaboration.generation check|reset", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(asyncio.run(_main(sys.argv[1:])))
