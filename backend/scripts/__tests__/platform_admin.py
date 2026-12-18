"""Making the first platform admin from the host's shell
(`scripts/platform_admin.py`): the account is made if there is none, found by
email whatever its case, made an admin once however often it is run, and
never a guest."""

import pytest
from sqlmodel import col, select

from conftest import TestSession
from database.models.user import User
from database.sqlmodel_utils.management import create_tables_for_models
from scripts.platform_admin import main, set_platform_admin


async def _admins(session: TestSession, email: str) -> list[bool]:
    session.expire_all()
    return list((await session.exec(select(User.platform_admin).where(col(User.email) == email))).all())


async def test_the_first_admin_is_made_and_running_it_again_changes_nothing(test_session: TestSession):
    await create_tables_for_models(test_session, User)

    first_admin = await set_platform_admin("  First.Admin@Example.edu ")
    assert (first_admin.email, first_admin.platform_admin) == ("first.admin@example.edu", True)
    again = await set_platform_admin("first.admin@example.edu")
    assert again.id == first_admin.id
    assert await _admins(test_session, "first.admin@example.edu") == [True]


async def test_an_existing_account_is_made_one_and_unmade(test_session: TestSession):
    await create_tables_for_models(test_session, User)
    existing = await User(email="someone@example.edu").create(test_session)

    assert (await set_platform_admin("someone@example.edu")).id == existing.id
    assert await _admins(test_session, "someone@example.edu") == [True]
    await set_platform_admin("someone@example.edu", admin=False)
    assert await _admins(test_session, "someone@example.edu") == [False]


async def test_a_guest_is_never_made_one(test_session: TestSession):
    await create_tables_for_models(test_session, User)
    await User(email="guest-abc@example.edu", guest=True).create(test_session)

    with pytest.raises(ValueError):
        await set_platform_admin("guest-abc@example.edu")
    assert await _admins(test_session, "guest-abc@example.edu") == [False]


async def test_the_command_says_what_it_did(test_session: TestSession, capsys: pytest.CaptureFixture[str]):
    await create_tables_for_models(test_session, User)

    assert await main(["not-an-email"]) == 1
    assert "not an email address" in capsys.readouterr().out
    assert await main(["boss@example.edu"]) == 0
    assert capsys.readouterr().out.strip() == "boss@example.edu is now a platform admin."
    assert await main(["boss@example.edu", "--remove"]) == 0
    assert capsys.readouterr().out.strip() == "boss@example.edu is no longer a platform admin."
