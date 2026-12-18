"""What the backend says about its database as it connects."""

from __future__ import annotations

import pytest

from database.config import CustomConfig
from database.root import Database


async def test_the_database_s_password_is_not_printed(
    capsys: pytest.CaptureFixture[str],
) -> None:
    """The line lands in every server's log, and so would the password."""
    canary = "never-in-a-log"
    database = Database()
    database.connect(CustomConfig("tutor", canary, "db:5432", "tutor"), null_pool=True)
    try:
        output = capsys.readouterr().out
    finally:
        await database.disconnect()

    assert canary not in output
    # Still says where it is connecting.
    assert "tutor:***@db:5432/tutor" in output
