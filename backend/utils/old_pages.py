"""A page opened before the rooms were made anew touches no file and no room.

After a change of service (COLLABORATION.md) each file has a new room, made
from its stored text. A tab left open through it is still in the old room. Its
saves and everybody else's overwrote each other every few seconds, and the
document it hands over, merged into the new room, says everything twice.

So a page says with each request which generation of rooms it was opened under
(`openedUnder` in `frontend/src/lib/api.ts`), and one of another generation is
answered 412. Nothing it sent is lost: its saves are queued in the browser,
and the page reloads (`frontend/src/lib/workspace/old-page.ts`), which sends
them.
"""

from __future__ import annotations

from typing import final

from starlette import status
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

HEADER = "x-rooms-generation"

serving: str | None = None
"""The generation this process started under. It can't change while the
process runs: a reset is made with the backend stopped."""


@final
class OldPages:
    """412 for what a page of another generation asks of a file or a room."""

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and serving is not None and _about_files_or_rooms(scope):
            opened_under = dict(scope["headers"]).get(HEADER.encode())
            if opened_under is not None and opened_under.decode("latin-1") != serving:
                refusal = JSONResponse(
                    {"detail": "This page was opened before the app was updated. Reload it."},
                    status_code=status.HTTP_412_PRECONDITION_FAILED,
                )
                return await refusal(scope, receive, send)
        await self.app(scope, receive, send)


def _about_files_or_rooms(scope: Scope) -> bool:
    path: str = scope["path"]
    if path == "/collaboration/token":
        # Without a room it asks which generation this is, which any page may.
        return b"room=" in scope["query_string"]
    return path.startswith(("/wsfs/", "/collaboration/"))
