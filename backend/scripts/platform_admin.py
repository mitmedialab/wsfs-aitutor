"""Make somebody a platform admin, from the host's shell.

A new deployment has nobody who can open the admin page: every sign-in
provider signs in only people who already have an account, and only a
platform admin can add one. This makes the first:

    ./backend/cli/platform-admin.sh someone@example.edu

which runs `python -m scripts.platform_admin someone@example.edu` in the
backend's container. The account is made if there is none. Sign-in matches
it by email, lowercased, so it is the email the sign-in provider gives for
that person. Once one admin can sign in, the admin page's Users panel makes
the rest.

`--remove` makes them an ordinary account again.
"""

from __future__ import annotations

import argparse
import asyncio

from database.models.user import User
from database.root import db


async def set_platform_admin(email: str, admin: bool = True) -> User:
    """The account with this email, made if there is none, as a platform
    admin (or not). Refuses (ValueError) to make a guest one, as the admin
    page does: a guest's account is anybody's who holds a guest link."""
    email = email.strip().lower()
    if "@" not in email:
        raise ValueError(f"{email!r} is not an email address.")
    async with db.session(force_no_expire_on_commit=True) as session:
        user = await User(email=email, platform_admin=admin).get_or_create(
            session, lambda cls: cls.email == email
        )
        if admin and user.guest:
            raise ValueError("A guest can't be made a platform admin.")
        if user.platform_admin != admin:
            user.platform_admin = admin
            session.add(user)
            await session.commit()
        return user


async def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="platform-admin", description=(__doc__ or "").split("\n\n")[0])
    parser.add_argument("email")
    parser.add_argument("--remove", action="store_true", help="make them an ordinary account again")
    args = parser.parse_args(argv)
    if "@" not in args.email:
        print(f"{args.email!r} is not an email address.")
        return 1
    try:
        user = await set_platform_admin(args.email, admin=not args.remove)
    except ValueError as reason:
        print(reason)
        return 1
    finally:
        await db.disconnect()
    print(f"{user.email} is {'now' if user.platform_admin else 'no longer'} a platform admin.")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
