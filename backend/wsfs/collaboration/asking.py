"""One request to a collaboration service, and telling a service that can't
be asked just now from one that answered no.

A service restarts, on every upgrade and after a crash, and for that while it
refuses connections, or whatever is in front of it answers for it. Nothing is
wrong with what was asked, and asking again is right: `ServiceAway`, which is
answered 503 with `Retry-After` (`main.py`), as a database that is away is
(`database/away.py`).
"""

from __future__ import annotations

from typing import Any

import httpx

AWAY = frozenset({429, 502, 503, 504})
"""What a proxy in front of a service answers for one it can't reach, and what
a hosted service (Liveblocks) answers for a minute to somebody who asked too
much of it. Asking again later is right for both, and asking more at once, as
is done about a refusal, is wrong."""

REFUSED = frozenset({400, 413, 422})
"""What a service answers about an update that it will never take (`RefusedUpdate`).
Not a 401 or a 403, which say that this host's key is wrong, nor a 404 or a 409,
which are about the room: once those are put right the same update is taken."""


class ServiceAway(Exception):
    """The collaboration service could not be asked, or can do nothing for
    anybody just now. It says nothing about any one room."""


async def ask(client: httpx.AsyncClient, method: str, path: str, **carrying: Any) -> httpx.Response:
    """The service's answer, whatever it is, or `ServiceAway`."""
    try:
        answer = await client.request(method, path, **carrying)
    except httpx.TransportError as problem:
        raise ServiceAway(f"{method} {client.base_url.host}{path}: {problem!r}") from problem
    if answer.status_code in AWAY:
        raise ServiceAway(f"{method} {client.base_url.host}{path}: {answer.status_code}")
    return answer
