"""What the app does as it starts, which the other tests skip."""

from __future__ import annotations

import gc

import pytest

import main
from database.root import Database


async def test_garbage_collections_skip_what_starting_made(
    test_db: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A full collection walks every object there is, on the event loop."""

    async def nothing() -> None: ...

    monkeypatch.setattr(main, "_at_start", nothing)
    before = gc.get_freeze_count()
    try:
        async with main.lifespan(main.app):
            assert gc.get_freeze_count() > before + 100_000
            assert len(gc.get_objects()) < 50_000
    finally:
        gc.unfreeze()
