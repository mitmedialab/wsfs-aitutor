"""A browser that goes while it is sending is no fault of the server's."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any
from uuid import uuid4

import pytest
from httpx import ASGITransport, AsyncClient

from routes.dependencies import authorize_workspace_write
from wsfs import main as wsfs


async def test_a_tab_closed_while_it_hands_over_is_no_error(monkeypatch: pytest.MonkeyPatch):
    """Every tab closed at the end of a class may be sending what it holds. Each
    left a traceback in the log, under a 500."""
    from main import app

    async def is_in_workspace(*_: Any) -> None: ...

    async def hang_up(scope: Any, receive: Any, send: Any) -> None:
        async def gone() -> dict[str, str]:
            return {"type": "http.disconnect"}

        await app(scope, gone, send)

    monkeypatch.setattr(wsfs, "require_entry_in_workspace", is_in_workspace)
    monkeypatch.setitem(app.dependency_overrides, authorize_workspace_write, uuid4)
    backend = SimpleNamespace(max_blob_bytes=100, keeper=SimpleNamespace(hand_over=None))
    monkeypatch.setitem(app.dependency_overrides, wsfs.backend_dependency, lambda: backend)
    async with AsyncClient(transport=ASGITransport(app=hang_up), base_url="http://test") as client:
        answer = await client.post(f"/wsfs/workspaces/{uuid4()}/rooms/{uuid4()}/updates", content=b"half of it")
    assert answer.status_code == 499
