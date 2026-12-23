"""A big request body is read only for somebody signed in."""

from __future__ import annotations

from collections.abc import Callable
from typing import final

from starlette import status
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

STRANGERS_MAY_SEND = 2**20
"""Bytes. Signing in, an LMS's launch and a guest link's redeeming, the only
things somebody not signed in sends, are a few kilobytes."""


@final
class BigBodies:
    """401 for a body over `STRANGERS_MAY_SEND` with no good access token.

    FastAPI reads and parses a JSON body before it runs a route's
    dependencies, so before it asks who is sending: 57 MB of JSON, which
    anybody could send, held the one event loop for three and a half seconds.
    `is_signed_in` is given the `Authorization` header. It checks a signature
    and asks no database.
    """

    def __init__(self, app: ASGIApp, is_signed_in: Callable[[str], bool]):
        self.app = app
        self._is_signed_in = is_signed_in

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http":
            headers = dict(scope["headers"])
            size = headers.get(b"content-length", b"")
            # No size, but a body to come (`chunked`): as good as a big one.
            is_big = int(size) > STRANGERS_MAY_SEND if size.isdigit() else b"transfer-encoding" in headers
            if is_big and not self._is_signed_in(headers.get(b"authorization", b"").decode("latin-1")):
                refusal = JSONResponse(
                    {"detail": "Not authenticated"},
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    headers={"WWW-Authenticate": "Bearer"},
                )
                return await refusal(scope, receive, send)
        await self.app(scope, receive, send)
