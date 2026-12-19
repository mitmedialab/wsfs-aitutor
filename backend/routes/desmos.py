"""Desmos for the whiteboard: whether it is configured, and its script,
which this server fetches with the deployment's API key."""

import asyncio
import os

from fastapi import APIRouter, HTTPException, Response
from httpx import AsyncClient
from pydantic import BaseModel

from routes import editors

router = APIRouter(prefix="")
desmos_api_key = os.environ.get("DESMOS_API_KEY") or None
"""OPTIONAL. Desmos graphs on the whiteboard need an API key from desmos.com;
without one, `/desmos.js` answers 404 and the whiteboard hides its Desmos tool
(it asks `/desmos/available` first -- see `frontend/src/lib/editors/whiteboard/desmos.ts`)."""

_script: str | None = None
"""The Desmos API script, once fetched.

KEPT, because it is the same 4 MB every time and every page that opens a
graph asks for it: fetching it from desmos.com per request made each one
depend on that connection, and one dropped connection was a graph that never
appeared. The version is pinned in the URL, so what is kept cannot go stale.
"""

TRIES = 3
"""Attempts at fetching the script before answering 502."""


class DesmosAvailable(BaseModel):
    available: bool


@router.get("/desmos/available", operation_id="desmos.available")
async def check_desmos_availability() -> DesmosAvailable:
    """Whether Desmos is configured, so the whiteboard can show its tool or not."""
    return DesmosAvailable(available=desmos_api_key is not None and editors.offers("board"))


@router.get("/desmos.js")
async def get_():
    """The Desmos API script, with the deployment's key.

    404 when `DESMOS_API_KEY` is unset; 502 when desmos.com could not be
    reached in `TRIES` attempts. Fetched once per process and kept.
    """
    global _script
    if desmos_api_key is None:
        raise HTTPException(404, "Desmos is not configured: set DESMOS_API_KEY")
    if _script is None:
        failure: Exception | None = None
        for attempt in range(TRIES):
            try:
                async with AsyncClient(timeout=30) as client:
                    response = await client.get(
                        f"https://www.desmos.com/api/v1.11.3/calculator.js?apiKey={desmos_api_key}"
                    )
                    response.raise_for_status()
                    _script = response.text
                    break
            except Exception as reason:  # noqa: BLE001 -- retried, then reported
                failure = reason
                await asyncio.sleep(0.5 * (attempt + 1))
        if _script is None:
            raise HTTPException(502, f"Could not reach Desmos: {failure}")
    return Response(
        content=_script,
        media_type="application/javascript",
        headers={"Cache-Control": "public, max-age=86400"},
    )
