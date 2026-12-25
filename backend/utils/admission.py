"""A bounded gate in front of the connection pool.

The pool is already admission control -- `pool.connect()` is the gate,
`CAPACITY` the limit, and SQLAlchemy's 30-second `pool_timeout` the policy.
It is just the worst shape of it: the queue behind it is unbounded, the wait
is longer than any client still cares about, and the refusal arrives from
inside a handler that has already parsed a body, authorized a user and done
its first query. Full price, paid for a request that is not served.

This is the same decision made earlier and cheaper. A request that cannot be
admitted is refused before it touches anything, in one place instead of
wherever a session happened to be opened.

WHY IT IS NOT JUST A SHORTER `pool_timeout`: saturation is self-feeding.
In-flight work is arrival rate times service time, and once requests start
waiting for connections the service time rises -- which raises the in-flight
count, at the same arrival rate, which lengthens the wait again. That is the
0-to-50-in-2.4-seconds shape of the incident this was written for, and the
reason it stayed pinned rather than drifting back down. Capping what may be
in flight cuts the loop: the requests that are admitted cannot be slowed by
queueing that never happens.

THE HALF THAT IS NOT HERE. Shedding works only if what is shed comes back
later and spread out. A client that retries a 503 immediately has turned a
latency problem into an amplification problem, and is worse off than if it
had waited. `Retry-After` is on every refusal for that reason -- but the
client has to honor it, and this cannot make it. See the note in `main` on
which callers currently do.
"""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Callable, Iterable

from fastapi.responses import JSONResponse

logger = logging.getLogger(__name__)

RESERVED_CONNECTIONS = 12
"""Connections the gate does not hand out.

A SLOT IS NOT A CONNECTION, and this is the correction for that. The gate
counts requests; the pool counts connections; and a request that fans out
holds several at once while occupying one slot. So the reserve has to cover
the fan-out of whatever is in flight, not merely the work that arrives by
some other door.

The one fan-out that matters is room warming. `warm_entries` is awaited INSIDE
a clone -- it is not background work, whatever its name suggests -- and it
fills rooms several at a time, each reconstructing a file on its own session.
That is bounded process-wide at 8 by `WARMING_GATE` rather than per call,
precisely so a number can be written down here: with a per-call gate, five
concurrent placements would want some forty-five connections against five
slots, and the pool would empty with this gate wide open. The rooms nobody
waits for (`wsfs/warming.py`) go through the same eight.

Eight for that, plus a little for the genuinely uncounted: a stream's replay
read, and whatever a lifespan does.

WHAT THIS DOES NOT COVER is a reconnect herd. Streams are waved through and
each still takes two short sessions, so sixty clients returning at once are
sixty times two connections this gate never sees. Four of them fit here, not
sixty. What actually bounds that shape is the client coalescing in
`warming.ts`, not any reserve that would still leave room to serve anybody.
"""

WAIT_SECONDS = 2.0
"""How long a request may queue before it is refused.

Long enough to ride out a burst that clears -- most do -- and short enough
that the answer arrives while somebody still wants it.
"""

RETRY_AFTER_SECONDS = 2

UNQUEUED_PATHS = ("/health", "/healthz", "/readyz")
"""Paths that must answer while everything else is being refused.

A liveness probe behind the gate turns "busy" into "restarted", which is the
one response guaranteed to make a saturated server worse.

Served by `routes/health.py`: `/healthz` (the process answers; what Docker's
healthcheck asks) and `/readyz` (the database answers and is migrated; what
Caddy and a deploy wait for). `/readyz` holds one connection at a time, for two
`SELECT`s and now and then a small write, so leaving it ungated costs at most
that.
"""

LONG_LIVED_SUFFIXES = ("/stream", "/collaboration/rooms/watch")
"""Suffixes of routes that are held open rather than answered and closed.

An SSE stream lives for minutes. Counting one against a concurrency limit would
mean a handful of connected clients exhausting the gate while doing nothing at
all -- so these are not admitted, they are waved through. They are cheap to
leave out: a stream reads the database for its replay, and then only briefly at
each heartbeat, holding no connection in between. A room watch
(`COLLABORATION=none`) is the same shape: one short query to check who is
asking, then up to half a minute holding nothing.
"""

UPLOADS = r"/workspaces/[^/]+/(?:blobs|assets)/[^/]+$"
"""Routes that are sent a file (`PUT`), which have a limit of their own.

A file arrives at the speed of somebody's connection, and holds no database
connection while it does. Counted against `limit`, a class sending photos over
one school's network had every slot, and everybody else in the app was refused
until the last of them was through.
"""

UPLOAD_LIMIT = 100
"""How many files may be on their way in at once. Each costs a megabyte of
memory (`wsfs/blobs/pieces.py`) and up to its size, 64 MB at most, of temporary
disk; and once it is here a connection for a moment, which the pool queues for.
"""


WAITS_ON_A_MODEL: tuple[str, ...] = ()
"""Routes that spend their time waiting on a language model, not the database.

EMPTY HERE: the tutor answers through a stream (see `LONG_LIVED_SUFFIXES`). The
one wait is `POST /chat`'s for the prefill's decider, a second at most
(`llms/tutor/prefill.py`), which is short enough to be admitted like any
request. A route that waits longer -- an add-on's, say -- belongs in this list, as a pattern such as
`r"/workspaces/[^/]+/judge$"`.

A SLOT IS SIZED AS A CONNECTION, and these hold none while they wait: the
auth dependency gives its connection back before the route body runs, and
the model is asked with no session open. Counted against `limit`, they
reserved a connection each for seconds -- for minutes, when a provider hung
-- that nobody used, and once enough of them were waiting, every save was
refused while the pool sat empty. That is what the production stalls were,
and what the profiling reproduced: 44% of saves shed at 13 ms each.

So they have their own limit, `MODEL_LIMIT`, and cannot touch the other.

Patterns rather than suffixes: a route elsewhere that merely ends the same
way can be a database write, and belongs behind the connection gate.
"""

MODEL_LIMIT = 20
"""How many model-bound requests may be in flight at once.

Not a connection count, so not sized against the pool. Production asks one
of these about every three minutes per student watching a file and takes
about three seconds to answer, so 120 students is two or three in flight;
twenty is room for a slow provider, and a limit on what a hung one can
pile up.
"""


OPENS_AN_ACTIVITY = "/workspace/default"
"""The request a person opens an activity with. The first time, it makes their
workspace and gives them its files: the most work of any request a student's
page sends, and the first of about fifteen that it takes to show an editor."""

OPENS_AT_ONCE = 6
"""How many activities may be being opened at once. The rest wait their turn.

A class that arrives together would otherwise fill every slot with first
requests, and the later requests of those already let in would queue behind
them: everybody gets their files at the end, together. In turn, the first have
an editor while the last still wait, and nobody waits longer than they would
have. A few and not one, because each waits on the database half its time.

A turn cannot be held by somebody who sends no body: the route is a `GET` that
reads none, so it is answered (or refused, to a stranger) without waiting for
one (`test_an_open_never_waits_for_a_body`).
"""

OPEN_WAIT_SECONDS = 20.0
"""How long an open may wait for its turn. It holds nothing meanwhile, and
refused it would come back later and start again at the end of the line."""


class Admission:
    """Refuse early, cheaply, and with a number attached.

    `Admission.latest` is the gate the app built, so `/readyz` can report
    its counters.

    PLAIN ASGI, not `BaseHTTPMiddleware`: the gate sits in front of every
    request, and `BaseHTTPMiddleware` costs a task group and a pair of body
    streams per request (about 3 ms of CPU per save on the perf harness,
    measured with the COI middleware below it rewritten the same way).
    Only `http` scopes are gated; anything else passes straight through.

    RELEASES AT RESPONSE-START, not after the body reaches the client.
    The slot is given back when the downstream app sends
    `http.response.start`, so it is returned a little before the request is
    over. That is deliberate rather than tolerated: by that point every
    session the handler opened has been closed and its connection returned,
    so holding the slot through the write to a slow socket would be
    reserving a connection nobody is going to ask for. A handler that fails
    before starting a response releases it on the way out.
    """

    latest: "Admission | None" = None

    def __init__(
        self,
        app,  # pyright: ignore[reportMissingParameterType]
        *,
        limit: int,
        wait_seconds: float = WAIT_SECONDS,
        retry_after: int = RETRY_AFTER_SECONDS,
        never_queued: Iterable[str] = UNQUEUED_PATHS,
        long_lived: Iterable[str] = LONG_LIVED_SUFFIXES,
        uploads: str = UPLOADS,
        upload_limit: int = UPLOAD_LIMIT,
        waits_on_a_model: Iterable[str] = WAITS_ON_A_MODEL,
        model_limit: int = MODEL_LIMIT,
        opens: str = OPENS_AN_ACTIVITY,
        opens_at_once: int = OPENS_AT_ONCE,
        open_wait_seconds: float = OPEN_WAIT_SECONDS,
    ) -> None:
        self.app = app
        Admission.latest = self
        self.limit = max(1, limit)
        self.model_limit = max(1, model_limit)
        self.upload_limit = max(1, upload_limit)
        self._wait = wait_seconds
        self._retry_after = str(retry_after)
        self._never_queued = tuple(never_queued)
        self._long_lived = tuple(long_lived)
        self._on_a_model = re.compile("|".join(waits_on_a_model) or r"(?!)")
        self._uploads = re.compile(uploads)
        self._slots = asyncio.Semaphore(self.limit)
        self._model_slots = asyncio.Semaphore(self.model_limit)
        self._upload_slots = asyncio.Semaphore(self.upload_limit)
        self._opens = opens
        self._open_wait = open_wait_seconds
        self.opens_at_once = max(1, opens_at_once)
        self._open_turns = asyncio.Semaphore(self.opens_at_once)
        self.in_flight = 0
        """Requests sized as a connection that are waiting for a slot, or being
        answered. What says whether anybody is waiting (`wsfs.main.warm_later`)."""
        self.admitted_count = 0
        self.shed_count = 0
        self.wait_count = 0
        """Counted rather than logged per request: a gate that is doing its job
        under load would otherwise write a line per refusal, at exactly the
        moment the process has nothing to spare."""

    def is_waved_through(self, path: str) -> bool:
        return path in self._never_queued or path.endswith(self._long_lived)

    def waits_on_a_model(self, path: str) -> bool:
        return self._on_a_model.search(path) is not None

    def is_an_upload(self, method: str, path: str) -> bool:
        return method == "PUT" and self._uploads.search(path) is not None

    def _slots_for(self, method: str, path: str) -> tuple[asyncio.Semaphore, int, str]:
        if self.waits_on_a_model(path):
            return self._model_slots, self.model_limit, "model-bound requests"
        if self.is_an_upload(method, path):
            return self._upload_slots, self.upload_limit, "uploads"
        return self._slots, self.limit, "requests"

    async def __call__(self, scope, receive, send) -> None:  # pyright: ignore[reportMissingParameterType]
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        path = scope["path"]
        if self.is_waved_through(path):
            return await self.app(scope, receive, send)

        counted = 1 if self._slots_for(scope["method"], path)[0] is self._slots else 0
        self.in_flight += counted
        waiting = True
        has_turn = False

        def answered() -> None:
            nonlocal waiting, has_turn
            if has_turn:
                has_turn = False
                self._open_turns.release()
            if waiting:
                waiting = False
                self.in_flight -= counted

        try:
            if path == self._opens:
                has_turn = await self._wait_for_slot(self._open_turns, self._open_wait)
                if not has_turn:
                    return await self._refuse(scope, receive, send, self.opens_at_once, "activities being opened")
            await self._admit(scope, receive, send, answered)
        finally:
            answered()

    async def _refuse(self, scope, receive, send, limit: int, what: str) -> None:  # pyright: ignore[reportMissingParameterType]
        self.shed_count += 1
        logger.warning("503 %s %s: %d %s already in flight", scope["method"], scope["path"], limit, what)
        response = JSONResponse(
            {"detail": "The server is busy. Try again in a moment."},
            status_code=503,
            headers={"Retry-After": self._retry_after},
        )
        await response(scope, receive, send)

    async def _admit(self, scope, receive, send, answered: Callable[[], None]) -> None:  # pyright: ignore[reportMissingParameterType]
        """Answer it once it has a slot, or refuse it. `answered` is called as
        the slot is given back, which is when its turn is too, if it had one:
        neither is held while somebody's connection takes the answer."""
        slots, limit, what = self._slots_for(scope["method"], scope["path"])
        if not await self._wait_for_slot(slots, self._wait):
            return await self._refuse(scope, receive, send, limit, what)

        self.admitted_count += 1
        released = False

        def release() -> None:
            nonlocal released
            if not released:
                released = True
                answered()
                slots.release()

        async def send_and_release(message) -> None:  # pyright: ignore[reportMissingParameterType]
            if message["type"] == "http.response.start":
                release()
            await send(message)

        try:
            await self.app(scope, receive, send_and_release)
        finally:
            release()

    async def _wait_for_slot(self, slots: asyncio.Semaphore, seconds: float) -> bool:
        """A slot, or False if one did not come free in time.

        `wait_for` cancels the pending `acquire` on timeout, and since 3.11
        `Semaphore.acquire` hands a permit back if it was granted as the
        cancellation arrived -- so a refusal here cannot leak a slot. On an
        older runtime this would slowly starve the gate to zero.
        """
        if slots.locked():
            self.wait_count += 1
        try:
            await asyncio.wait_for(slots.acquire(), seconds)
        except (TimeoutError, asyncio.TimeoutError):
            return False
        return True
