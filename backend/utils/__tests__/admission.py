"""What the gate admits, what it refuses, and what it never queues.

Over a bare Starlette app rather than the real one: the behavior under test
is the middleware's, and a route that sleeps on command says more about a
concurrency limit than a route that talks to a database.
"""

from __future__ import annotations

import asyncio

from httpx import ASGITransport, AsyncClient
from starlette.applications import Starlette
from starlette.responses import PlainTextResponse
from starlette.routing import Route

from utils.admission import Admission

MODEL_ROUTES = (
    r"/workspaces/[^/]+/progress$",
    r"/workspaces/[^/]+/study/hints$",
)
"""Two routes that wait on a model, as an app would list them in
`waits_on_a_model`. The gate's own default lists none."""


def _app(
    *,
    limit: int,
    wait_seconds: float = 0.05,
    hold_seconds: float = 0.0,
    model_limit: int = 20,
    on_the_model: float = 0.0,
):
    """An app whose one route can be made to occupy its slot for `hold_seconds`."""
    concurrency = {"now": 0, "most": 0}

    async def slow(_request):
        concurrency["now"] += 1
        concurrency["most"] = max(concurrency["most"], concurrency["now"])
        try:
            if hold_seconds:
                await asyncio.sleep(hold_seconds)
            return PlainTextResponse("ok")
        finally:
            concurrency["now"] -= 1

    async def judging(_request):
        """A model that takes `on_the_model` to answer, holding no connection."""
        concurrency["model"] = concurrency.get("model", 0) + 1
        concurrency["most_model"] = max(concurrency.get("most_model", 0), concurrency["model"])
        try:
            await asyncio.sleep(on_the_model)
            return PlainTextResponse("judged")
        finally:
            concurrency["model"] -= 1

    app = Starlette(
        routes=[
            Route("/slow", slow),
            Route("/health", lambda _r: PlainTextResponse("alive")),
            Route("/workspaces/x/stream", slow),
            Route("/wsfs/workspaces/x/progress", judging, methods=["POST"]),
            Route("/wsfs/workspaces/x/study/hints", judging, methods=["POST"]),
        ]
    )
    app.add_middleware(
        Admission,
        limit=limit,
        wait_seconds=wait_seconds,
        model_limit=model_limit,
        waits_on_a_model=MODEL_ROUTES,
    )
    return app, concurrency


def _client(app) -> AsyncClient:
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://gate")


async def test_requests_under_the_limit_are_all_admitted():
    app, concurrency = _app(limit=4, hold_seconds=0.02)
    async with _client(app) as client:
        answers = await asyncio.gather(*(client.get("/slow") for _ in range(4)))
    assert [a.status_code for a in answers] == [200] * 4
    assert concurrency["most"] == 4


async def test_the_limit_is_a_limit():
    """Twelve at once against four slots: none may be in the route together."""
    app, concurrency = _app(limit=4, wait_seconds=5.0, hold_seconds=0.02)
    async with _client(app) as client:
        answers = await asyncio.gather(*(client.get("/slow") for _ in range(12)))
    assert [a.status_code for a in answers] == [200] * 12
    assert concurrency["most"] <= 4, "more requests were in the route than slots exist"


async def test_what_cannot_be_admitted_in_time_is_shed_with_retry_after():
    app, _ = _app(limit=2, wait_seconds=0.05, hold_seconds=0.5)
    async with _client(app) as client:
        answers = await asyncio.gather(*(client.get("/slow") for _ in range(8)))

    codes = [a.status_code for a in answers]
    assert codes.count(200) == 2, f"expected the two that fit, got {codes}"
    shed = [a for a in answers if a.status_code == 503]
    assert len(shed) == 6
    assert all(a.headers["Retry-After"] == "2" for a in shed)
    assert all("busy" in a.json()["detail"] for a in shed)


async def test_a_shed_request_does_not_cost_a_slot():
    """A refusal that leaked its permit would starve the gate to nothing.

    `wait_for` cancels the pending `acquire`, and the win here is that the
    gate is still worth its full limit afterwards -- so this fails loudly on a
    runtime whose `Semaphore` does not hand a permit back on cancellation.
    """
    app, concurrency = _app(limit=2, wait_seconds=0.05, hold_seconds=0.3)
    async with _client(app) as client:
        # Six of these are shed. Every one of those canceled an `acquire`.
        _ = await asyncio.gather(*(client.get("/slow") for _ in range(8)))
        answers = await asyncio.gather(*(client.get("/slow") for _ in range(2)))

    assert [a.status_code for a in answers] == [200, 200]
    assert concurrency["most"] == 2


async def test_health_is_answered_while_everything_else_is_refused():
    app, _ = _app(limit=1, wait_seconds=0.05, hold_seconds=0.4)
    async with _client(app) as client:
        occupy = asyncio.ensure_future(client.get("/slow"))
        await asyncio.sleep(0.05)

        alive = await client.get("/health")
        refusal = await client.get("/slow")
        assert (await occupy).status_code == 200

    assert alive.status_code == 200, "a liveness probe must not queue"
    assert refusal.status_code == 503, "and the gate must still be shut"


async def test_a_stream_is_waved_through_rather_than_counted():
    """A route held open for minutes cannot be allowed to hold a slot."""
    app, _ = _app(limit=1, wait_seconds=0.05, hold_seconds=0.3)
    async with _client(app) as client:
        streams = await asyncio.gather(
            *(client.get("/workspaces/x/stream") for _ in range(4))
        )
    assert [s.status_code for s in streams] == [200] * 4


def test_paths_are_classified_the_way_the_names_say():
    gate = Admission(None, limit=1, waits_on_a_model=MODEL_ROUTES)  # pyright: ignore[reportArgumentType]
    assert gate.is_waved_through("/health")
    assert gate.is_waved_through("/wsfs/workspaces/abc/stream")
    assert gate.is_waved_through("/collaboration/rooms/watch")
    assert not gate.is_waved_through("/collaboration/rooms")
    assert not gate.is_waved_through("/wsfs/workspaces/abc/entries/d/content")
    assert not gate.is_waved_through("/streaming-not-a-stream")

    assert gate.waits_on_a_model("/wsfs/workspaces/abc/progress")
    assert gate.waits_on_a_model("/wsfs/workspaces/abc/study/hints")
    assert not gate.waits_on_a_model("/elsewhere/progress"), "a database write, not a model"
    assert not gate.waits_on_a_model("/wsfs/workspaces/abc/study/hint-reactions")
    assert not gate.waits_on_a_model("/wsfs/workspaces/abc/transactions")


async def test_saves_are_admitted_while_every_model_slot_is_taken():
    """The production stall: slow model calls filled the gate and saves got 503.

    A model-bound request holds no connection, so it must not hold one of the
    slots that are sized as connections. Here every model slot is busy for
    longer than a save may queue, and the saves still go straight in.
    """
    app, _ = _app(limit=2, model_limit=3, wait_seconds=0.05, on_the_model=0.5)
    async with _client(app) as client:
        progress_requests = [
            asyncio.ensure_future(client.post("/wsfs/workspaces/x/progress"))
            for _ in range(3)
        ]
        await asyncio.sleep(0.05)
        saves = await asyncio.gather(*(client.get("/slow") for _ in range(2)))
        verdicts = await asyncio.gather(*progress_requests)

    assert [s.status_code for s in saves] == [200, 200]
    assert [j.status_code for j in verdicts] == [200] * 3


async def test_model_bound_requests_have_a_limit_of_their_own():
    """And it is a limit: a hung provider cannot pile up without bound."""
    app, concurrency = _app(limit=10, model_limit=2, wait_seconds=0.05, on_the_model=0.4)
    async with _client(app) as client:
        answers = await asyncio.gather(
            *(client.post("/wsfs/workspaces/x/study/hints") for _ in range(5)),
            *(client.post("/wsfs/workspaces/x/progress") for _ in range(3)),
        )
    codes = [a.status_code for a in answers]
    assert codes.count(200) == 2 and codes.count(503) == 6, codes
    assert concurrency["most_model"] == 2
    assert all(a.headers["Retry-After"] == "2" for a in answers if a.status_code == 503)
