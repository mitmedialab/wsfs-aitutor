"""A page opened under another collaboration service touches no file and no room.

After a change of `COLLABORATION` a tab left open through it is still connected
to the old service. What it saves is as good as ever, but nobody else's typing
would reach it, nor its own them, until each was saved.

So a page says with each request which service it was opened under
(`openedUnder` in `frontend/src/lib/api.ts`), and one of another is answered
412. Nothing it sent is lost: its saves are queued in the browser, and the page
reloads (`frontend/src/lib/workspace/old-page.ts`), which sends them.
"""

from __future__ import annotations

from typing import final

from starlette import status
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

HEADER = "x-collaboration-service"

serving: str | None = None
"""The service this process started under (`COLLABORATION`)."""


@final
class OldPages:
    """412 for what a page opened under another service asks of a file or a room."""

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and serving is not None and _about_files_or_rooms(scope):
            headers = dict(scope["headers"])
            # The other is what a page of the version before says, and names no service.
            opened_under = headers.get(HEADER.encode(), headers.get(b"x-rooms-generation"))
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
        # Without a room it asks which service this is, which any page may.
        return b"room=" in scope["query_string"]
    return path.startswith(("/wsfs/", "/collaboration/"))
