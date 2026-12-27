"""A page opened under another collaboration service touches no file and no room.

Before the documents' host (`wsfs/host.py`) a page was connected to Liveblocks or
Y-Sweet, and one left open since then still is. What it saves can't be taken, and
nobody else's typing would reach it, nor its own them.

So a page says with each request which service it was opened under, and one of
another is answered 412. Nothing it sent is lost: its saves are queued in the
browser, and the page reloads (`frontend/src/lib/workspace/old-page.ts`), which
sends them.
"""

from __future__ import annotations

from typing import final

from starlette import status
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

HEADER = "x-collaboration-service"

SERVING = "hocuspocus"
"""What a page of today says: its files are carried by the documents' host."""


@final
class OldPages:
    """412 for what a page opened under another service asks of a file or a room."""

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and _about_files_or_rooms(scope):
            headers = dict(scope["headers"])
            opened_under = headers.get(HEADER.encode())
            if opened_under is not None and opened_under.decode("latin-1") != SERVING:
                refusal = JSONResponse(
                    {"detail": "This page was opened before the app was updated. Reload it."},
                    status_code=status.HTTP_412_PRECONDITION_FAILED,
                )
                return await refusal(scope, receive, send)
        await self.app(scope, receive, send)


def _about_files_or_rooms(scope: Scope) -> bool:
    path: str = scope["path"]
    if path == "/collaboration/token":
        # Without a room it asks which service this is, which any page may.
        return b"room=" in scope["query_string"]
    return path.startswith(("/wsfs/", "/collaboration/"))
