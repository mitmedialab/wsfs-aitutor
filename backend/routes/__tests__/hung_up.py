"""What is answered to a browser that went while it was sending."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any
from uuid import uuid4

import pytest
from httpx import ASGITransport, AsyncClient

from wsfs import main as wsfs


async def test_a_tab_closed_while_it_sends_a_file_is_no_error(monkeypatch: pytest.MonkeyPatch):
    """Each left a traceback in the log, under a 500."""
    from main import app

    async def holds(_: str) -> bool:
        return True

    async def hang_up(scope: Any, receive: Any, send: Any) -> None:
        async def gone() -> dict[str, str]:
            return {"type": "http.disconnect"}

        await app(scope, gone, send)

    monkeypatch.setitem(app.dependency_overrides, wsfs.authorize_storing, lambda: None)
    backend = SimpleNamespace(max_blob_bytes=100, blobs=SimpleNamespace(holds=holds))
    monkeypatch.setitem(app.dependency_overrides, wsfs.backend_dependency, lambda: backend)
    async with AsyncClient(transport=ASGITransport(app=hang_up), base_url="http://test") as client:
        answer = await client.put(f"/wsfs/workspaces/{uuid4()}/blobs/a-digest", content=b"half of it")
    assert answer.status_code == 499
