"""The FastAPI app: its startup, its middleware and every router.

Run with `fastapi run main.py` (or `dev`). In development it also mounts
`/dev` and seeds a made-up class (`dev.populate_for_development`); in a
deployment it serves the built frontend from `./static` at `/`.
"""

from database.away import DatabaseAway, InternalClientError, PoolTimeout, is_away
from database.root import db, CAPACITY
from utils.admission import Admission, RESERVED_CONNECTIONS
from routes import (
    activity,
    agent_login,
    auth,
    call,
    collaboration,
    desmos,
    health,
    lti,
    user,
)
from routes.admin import (
    activity as admin_activity,
    agent as admin_agent,
    auth as admin_auth,
    user as admin_user,
    course as admin_course,
    file_system as admin_file_system,
    lti as admin_lti,
)
from mode import test_mode, dev_mode
from routes.dependencies import holds_access_token
from utils import old_pages
from utils.base58 import NotAnId
from utils.big_bodies import BigBodies
from utils.frontend import Frontend
from utils.jwt import JWT_Config
from utils.logs import RequestLog, configure_logging
from wsfs.collaboration import ServiceAway, read_collaboration_kind as collaboration_chosen
from wsfs.collaboration import generation as rooms_generation

from wsfs.main import router as wsfs_router
from wsfs.backend import get_backend
from wsfs.limits import RETRY_AFTER_SECONDS, WorkspaceBusy
from llms.tutor.routes import router as tutor_router

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response
from fastapi.middleware.cors import CORSMiddleware
from starlette.requests import ClientDisconnect
from sqlalchemy.exc import DBAPIError, IntegrityError

from contextlib import asynccontextmanager
import asyncio
import gc
import logging
import os

if not test_mode:  # pytest captures the log with handlers of its own
    configure_logging()

_log = logging.getLogger(__name__)


from routes.workspace import endpoints as workspace
from routes.workspace import files as workspace_files
from routes.workspace import guest_links as workspace_guest_links


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Refuse to start without what a deployment needs, connect, claim this
    database's rooms for the chosen collaboration service, in development
    seed a made-up class, and check the files the app acts on."""
    JWT_Config.secret_key()  # refuses to start a deployment without JWT_SECRET_KEY
    collaboration_chosen()  # and one that names no collaboration service
    db.connect()
    # ...or another than the one this database's rooms are in (COLLABORATION.md,
    # "Changing service").
    async with db.session() as session:
        await rooms_generation.claim(session, collaboration_chosen())
        old_pages.serving = await rooms_generation.current(session)
    if dev_mode:
        from dev import populate_for_development

        await populate_for_development()
    # Give every course and activity its settings file
    # (routes/settings_files.py), then catch up on any write to a file the
    # app acts on that committed while nothing was watching (wsfs/watch.py).
    # In the background: a check of a file that hasn't moved on is two
    # reads, but there is one per course and activity.
    reconciliation = asyncio.create_task(_at_start())
    # What importing the app made, some 300,000 objects, is here for good, and
    # each full garbage collection walked all of it on the event loop: 300 to
    # 450 ms in which nobody was answered. Set aside here, before the first
    # request: whatever a request had in hand would be kept for good too. The
    # task above leaves next to nothing behind, so this doesn't wait for it.
    _ = gc.collect()
    gc.freeze()
    yield
    _ = reconciliation.cancel()


async def _at_start() -> None:
    from routes import settings_files

    await settings_files.write_first_settings_files()
    await get_backend().watcher.reconcile()


# The API's own pages (/docs, /redoc, /openapi.json) are for development: in
# production they would list every route to anyone. `npm run api` builds the
# frontend's client from `app.openapi()`, which needs none of them.
app = FastAPI(
    lifespan=lifespan,
    docs_url="/docs" if dev_mode else None,
    redoc_url="/redoc" if dev_mode else None,
    openapi_url="/openapi.json" if dev_mode else None,
)


@app.exception_handler(NotAnId)
async def not_an_id(request: Request, error: NotAnId) -> JSONResponse:
    """An id that isn't one names nothing: 404, as for one that names nothing
    that exists, rather than the 500 an uncaught `ValueError` would be."""
    return JSONResponse(status_code=404, content={"detail": "Not found."})


@app.exception_handler(IntegrityError)
async def names_nothing(request: Request, error: IntegrityError) -> JSONResponse:
    """A row that would point at a user, a course or an activity there isn't
    any more, or never was: 404, as above. Any other is a mistake here."""
    if getattr(error.orig, "sqlstate", None) != "23503":  # foreign_key_violation
        raise error
    return JSONResponse(status_code=404, content={"detail": "Not found."})


@app.exception_handler(WorkspaceBusy)
async def workspace_busy(request: Request, error: WorkspaceBusy) -> JSONResponse:
    """A write that could not have its workspace within the limits
    (`wsfs.limits`): nothing was applied, so 503 and a time to come back,
    which the client's transport waits out and retries."""
    _log.warning("503 %s %s: %s", request.method, request.url.path, error.reason)
    return JSONResponse(
        status_code=503,
        content={"detail": "This workspace is busy. Try again shortly."},
        headers={"Retry-After": str(RETRY_AFTER_SECONDS)},
    )


@app.exception_handler(DatabaseAway)
@app.exception_handler(PoolTimeout)
@app.exception_handler(DBAPIError)
@app.exception_handler(InternalClientError)
async def database_away(request: Request, error: Exception) -> JSONResponse:
    """The database could not be asked, or went away in the middle
    (`database/away.py`), in whatever route: 503 and a time to come back. Any
    other database error stays the 500 it is."""
    if not is_away(error):
        raise error
    _log.error("503 %s %s: %s", request.method, request.url.path, error)
    return JSONResponse(
        status_code=503,
        content={"detail": "The server can't reach its database. Try again shortly."},
        headers={"Retry-After": str(RETRY_AFTER_SECONDS)},
    )


@app.exception_handler(ClientDisconnect)
async def hung_up(request: Request, error: ClientDisconnect) -> Response:
    """The browser went while it was sending: a tab closed, or its network.
    Nobody reads this answer. 499 is what proxies log for it, and is no error."""
    return Response(status_code=499)


@app.exception_handler(ServiceAway)
async def collaboration_away(request: Request, error: ServiceAway) -> JSONResponse:
    """The collaboration service is down or starting
    (`wsfs/collaboration/asking.py`): 503 and a time to come back. The browser
    asks again for as long as the file is open."""
    _log.warning("503 %s %s: %s", request.method, request.url.path, error)
    return JSONResponse(
        status_code=503,
        content={"detail": "Working together isn't possible just now. Try again shortly."},
        headers={"Retry-After": str(RETRY_AFTER_SECONDS)},
    )


_ISOLATION_HEADERS = [
    (b"cross-origin-embedder-policy", b"require-corp"),
    (b"cross-origin-opener-policy", b"same-origin"),
    (b"cross-origin-resource-policy", b"cross-origin"),
]
_ISOLATION_NAMES = frozenset(name for name, _ in _ISOLATION_HEADERS)


class CrossOriginIsolationHeaders:
    """Make every page cross-origin isolated.

    Browsers give `SharedArrayBuffer` only to an isolated page, and the
    Python and C++ kernels run in workers that share memory through one.
    `require-corp` means everything the page loads from elsewhere must
    allow it. See `test_every_response_is_cross_origin_isolated`.

    PLAIN ASGI, not `BaseHTTPMiddleware`: it only rewrites the headers of
    `http.response.start`, and `BaseHTTPMiddleware` would cost a task group
    and body streams on every request. Headers of the same names set by a
    route are replaced, as assigning them on a `Response` did.
    """

    def __init__(self, app):  # pyright: ignore[reportMissingParameterType]
        self.app = app

    async def __call__(self, scope, receive, send):  # pyright: ignore[reportMissingParameterType]
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        async def send_isolated(message):  # pyright: ignore[reportMissingParameterType]
            if message["type"] == "http.response.start":
                headers = [
                    header
                    for header in message.get("headers", [])
                    if header[0].lower() not in _ISOLATION_NAMES
                ]
                message = {**message, "headers": headers + _ISOLATION_HEADERS}
            await send(message)

        await self.app(scope, receive, send_isolated)


app.add_middleware(CrossOriginIsolationHeaders)

app.add_middleware(Admission, limit=CAPACITY - RESERVED_CONNECTIONS)
"""ADDED BEFORE CORS, which means CORS wraps it (see
`test_cors_wraps_the_admission_gate`): middleware added later sits
further out, and a 503 that reaches a browser without the CORS headers cannot
be read by the page that asked for it. It arrives as an opaque network error
instead of the one status a client is supposed to know how to wait out.

THE CLIENT HONORS THIS. `transport.send` resends a 503 with jittered
exponential backoff, waiting at least as long as `Retry-After` asks, and
`content.ts` forgets a failed read so a later one reaches the network again.
Above that, `loop.ts` re-enters Initialize on its own 500ms-to-30s ladder --
which is why Initialize is deliberately NOT marked replayable at the
transport, so a shed reconnect backs off once rather than four times.

`WAIT_SECONDS` is therefore a latency choice and not a safety margin: two
seconds is how long a request may sit before the client is told to come back,
not the point past which something breaks.
"""

app.add_middleware(BigBodies, is_signed_in=holds_access_token)
"""Before CORS too, so that a page can read the 401 and renew its token."""

app.add_middleware(old_pages.OldPages)
"""And so that an old page can read that it is one."""

# Only development has a page on another origin (Vite's, Storybook's): in
# production the frontend is served by this same backend, so no origin is
# allowed but its own.
app.add_middleware(
    CORSMiddleware,
    allow_origins=(
        [
            "http://localhost:5173",
            "http://localhost:5174",
            "http://localhost:6006",
        ]
        if dev_mode
        else []
    ),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


app.add_middleware(RequestLog)
"""LAST, so outermost: every line logged under a request carries its id."""

app.include_router(health.router)
app.include_router(auth.router)
app.include_router(agent_login.router)

app.include_router(admin_auth.router)
app.include_router(admin_course.router)
app.include_router(admin_activity.router)
app.include_router(admin_user.router)
app.include_router(admin_file_system.router)
app.include_router(admin_agent.router)
app.include_router(admin_lti.router)

app.include_router(call.router)
app.include_router(activity.router)
app.include_router(collaboration.router)
app.include_router(desmos.router)
app.include_router(lti.router)
app.include_router(user.router)
app.include_router(workspace.router)
app.include_router(workspace_files.router)
app.include_router(workspace_guest_links.router)

app.include_router(wsfs_router)
# The tutor, at the same prefix: asking, the transcript, progress.
app.include_router(tutor_router)

static_frontend = os.path.join(os.getcwd(), "static")

if dev_mode:
    from routes.dev import router

    app.include_router(router)
elif not os.path.exists(static_frontend):
    print("No static directory -- could this be a mistake?")
elif not test_mode:
    app.mount("/", Frontend(directory=static_frontend, html=True), name="frontend")
