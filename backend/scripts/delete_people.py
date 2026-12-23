"""Delete accounts, with their workspaces and everything in those.

    ./backend/cli/delete-people.sh ada@example.edu
    ./backend/cli/delete-people.sh 'loadtest-%'

which runs `python -m scripts.delete_people` in the backend's container.

The database refuses to delete what holds somebody's work (`ON DELETE
RESTRICT`), so this goes from the leaves up. It finds the leaves by asking the
database what points at what, so a new table under a workspace is covered as it
is. One transaction: whom it lists is whom it deletes, and all of them or none.

Only what is in THEIR workspaces goes with them. Somebody who also wrote in
another person's is refused by the database: a file is read by putting together
everything that was ever written in it, and without their part the other
person's could not be read again.
"""

from __future__ import annotations

import argparse
import asyncio
from collections.abc import Callable
from uuid import UUID

from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncConnection, create_async_engine
from sqlalchemy.pool import NullPool
from sqlmodel import text

from database.config import ConfigFromEnvironment, config_to_url

PEOPLE = text(
    "SELECT id, email, (SELECT count(*) FROM workspaces WHERE user_id = users.id) AS workspaces "
    "FROM users WHERE email LIKE :who ORDER BY email"
)

WHAT_POINTS_AT_WHAT = text(
    "SELECT confrelid::regclass::text AS holder, held.attname AS key, conrelid::regclass::text AS held, holds.attname AS via "
    "FROM pg_constraint "
    "JOIN pg_attribute held ON held.attrelid = confrelid AND held.attnum = confkey[1] "
    "JOIN pg_attribute holds ON holds.attrelid = conrelid AND holds.attnum = conkey[1] "
    "WHERE contype = 'f' AND confdeltype <> 'n' ORDER BY 1, 3, 4"
)


async def delete_with_what_it_holds(connection: AsyncConnection, table: str, which: str, **values: object) -> None:
    """Delete the rows of `table` for which the SQL `which` is true, and first
    every row that points at one, and first every row that points at those."""
    points: dict[str, list[tuple[str, str, str]]] = {}
    for holder, key, held, via in await connection.execute(WHAT_POINTS_AT_WHAT):
        points.setdefault(holder, []).append((key, held, via))

    async def delete(table: str, which: str, inside: tuple[str, ...]) -> None:
        for key, held, via in points.get(table, []):
            # A workspace holds the tutor's workspace beside it, which holds
            # no other: a table is gone through once more under itself.
            if inside.count(held) < 2:
                await delete(held, f'"{via}" IN (SELECT "{key}" FROM {table} WHERE {which})', (*inside, held))
        _ = await connection.execute(text(f"DELETE FROM {table} WHERE {which}"), values)

    await delete(table, which, (table,))


def pattern_of(who: str) -> str:
    """`who` for LIKE: lowercased, as sign-in compares emails, with `%` for
    anything and every other character itself. `_` is LIKE's own sign for any
    one character, and in many a school's emails."""
    return who.strip().lower().replace("\\", "\\\\").replace("_", "\\_")


async def delete_people(who: str, agreed: Callable[[list[tuple[str, int]]], bool]) -> int:
    """Delete everybody whose email is `who`, once `agreed` says yes to the
    list of them and how many workspaces each has. Returns how many went.
    `ValueError` for a `who` that names everybody, `LookupError` for one that
    names nobody, and `IntegrityError` for people whose work is in others'."""
    if not who.replace("%", "").strip():
        raise ValueError("That is everybody. Name an email, or how it starts or ends.")
    engine = create_async_engine(config_to_url(ConfigFromEnvironment()), poolclass=NullPool)
    try:
        async with engine.begin() as connection:
            found = (await connection.execute(PEOPLE, {"who": pattern_of(who)})).all()
            if not found:
                raise LookupError(f"Nobody has the email {who!r}.")
            if not agreed([(email, workspaces) for _, email, workspaces in found]):
                return 0
            people: list[UUID] = [id for id, _, _ in found]
            _ = await connection.execute(text("SET LOCAL lock_timeout = '5s'"))
            await delete_with_what_it_holds(connection, "workspaces", "user_id = ANY(:people)", people=people)
            _ = await connection.execute(text("DELETE FROM users WHERE id = ANY(:people)"), {"people": people})
            return len(people)
    finally:
        await engine.dispose()


async def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="delete-people", description=(__doc__ or "").split("\n\n")[0])
    parser.add_argument("who", help="their email; %% in it stands for anything")
    parser.add_argument("--yes", action="store_true", help="don't ask")
    args = parser.parse_args(argv)

    def agreed(people: list[tuple[str, int]]) -> bool:
        for email, workspaces in people:
            print(f"{email}  ({workspaces} workspaces)")
        if args.yes:
            return True
        try:
            return input(f"Delete these {len(people)} and all their work, for good? Type yes: ").strip() == "yes"
        except EOFError:
            return False

    try:
        gone = await delete_people(args.who, agreed)
    except (ValueError, LookupError) as reason:
        print(reason)
        return 1
    except IntegrityError as refusal:
        print(f"Nobody was deleted: one of them wrote in somebody else's workspace.\n{refusal.orig}")
        return 1
    print(f"Deleted {gone}." if gone else "Nobody was deleted.")
    return 0 if gone else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
