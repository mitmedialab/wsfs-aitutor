"""The file system's router (`router`, at `/wsfs`), and the units of work behind it.

Every WRITE -- transactional requests and Initialize alike -- flows through the
workspace's controller: serialized per workspace, fanned out after commit.
READS (content, blobs, documents) bypass it; MVCC handles them. The first time
anybody opens a file its document begins, which changes nothing anybody can
see: under the workspace's lock, and in no controller.

WHAT THE DOCUMENTS' HOST IS TOLD of a write (`service.Told`) is told once that is
committed, and nobody waits for it (`host.Errands`).

Nothing here decides who anybody is. Which user may reach a workspace is the
app's own `authorize_workspace_access`: given the request, the user, and
raising is how it refuses. The database and the blob store come from
`backend.get_backend`, built on first use, so importing this connects to
nothing.

TOPOLOGY INVARIANT: exactly one process serves a workspace's writes and
streams. `refuse_to_split_the_brain` catches the likeliest way to break it, and
nothing catches the rest. SYNCING.md ("Traps") says what breaks with it.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import secrets
from collections.abc import (
    AsyncGenerator,
    AsyncIterator,
    Awaitable,
    Callable,
    Collection,
    Iterable,
    Mapping,
    Sequence,
)
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Annotated, Any, final
from uuid import UUID

from fastapi import (
    APIRouter,
    Body,
    Depends,
    FastAPI,
    HTTPException,
    Request,
    Response,
)
from fastapi import Path as APIPath
from fastapi.responses import JSONResponse, StreamingResponse
from sqlalchemy import delete, func
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.sqlmodel_utils.associations import now
from routes.dependencies import (
    READ_ONLY,
    Reach,
    authorize_workspace_access,
    authorize_workspace_reach,
    authorize_workspace_write,
    reach_now,
)
from routes.storing import MB, Storer, authorize_storing

from . import history as history_of
from . import records
from .minted import mint, minted_at
from . import clone as cloning
from . import place as placing
from . import reconstruct, refusals, service
from . import documents
from .host import HandedIn, PlacedEdit, StoredDocument, name_room
from .backend import Backend, backend_dependency, is_built, get_backend
from .blobs import receive
from .clone import CloneResult
from .place import PlacementResult
from .watch import WatchedState
from .contract import (
    BinaryBody,
    TextBody,
    Create,
    Delete,
    ExecutionRecord,
    Executions,
    History,
    InitializeRequest,
    InitializeResponse,
    Execute,
    Kind,
    Occurrence,
    OpenedDocument,
    PlacementRequest,
    ReconstructionRequest,
    ReconstructionResponse,
    Refusal,
    Rejection,
    RejectedTransaction,
    SeenVersions,
    Snapshot,
    SnapshotEntry,
    SnapshotRecord,
    StreamEvent,
    SubmittedRequest,
    TextContentResponse,
)
from .controller import Notice, StreamItem, WorkspaceController
from .models import (
    Origin,
    BlobContent,
    Entry,
    Head,
    LooseBlob,
    RefusedBlob,
    RefusedText,
    StreamToken,
    TextContent,
)
from .stream import CommittedEvent, Positions
from .text import DamagedText
from . import limits
from .resolve import resolve_content
from .spent import Reader

_log = logging.getLogger(__name__)

TOKEN_TTL = timedelta(seconds=60)

SHARDING_ACKNOWLEDGMENT = "WSFS_WORKSPACES_ARE_ROUTED_STICKILY"


def refuse_to_split_the_brain() -> None:
    """One process per workspace is a correctness requirement, and `--workers 4`
    is one keystroke from silently violating it. Session affinity is not the
    fix either: routing that may fail is, for correctness, routing that does
    not exist. Anyone who has genuinely solved it says so out loud.

    This reads the environment, which is where the mistake usually lives but
    not where it always lives: `WEB_CONCURRENCY` is only uvicorn's DEFAULT for
    `--workers`, so an explicit `--workers 4` sets nothing here and starts
    four processes anyway. Nothing in this codebase catches that -- running
    one instance is the host's promise, and `controller.py` and SYNCING.md say
    what it costs to break it."""
    workers = int(os.getenv("WEB_CONCURRENCY", "1"))
    if workers > 1 and not os.getenv(SHARDING_ACKNOWLEDGMENT):
        raise RuntimeError(
            f"WEB_CONCURRENCY={workers} would serve one workspace from several "
            f"processes. Run a single worker, or set {SHARDING_ACKNOWLEDGMENT} "
            "once each workspace is pinned to exactly one of them."
        )


# -- reconciliation --------------------------------------------------------------


@dataclass
class Reconciliation:
    """Initialize's verdict on a presented outbox, in the order it was given."""

    applied_transactions: list[UUID] = field(default_factory=list)
    beside_transactions: list[UUID] = field(default_factory=list)
    """Those of them that were kept beside their file."""
    rejected_transactions: list[RejectedTransaction] = field(default_factory=list)
    events: list[CommittedEvent] = field(default_factory=list)
    has_replays: bool = False
    """Some of it had been applied before (`Outcome.is_replay`)."""

    def record(self, transaction: UUID, outcome: service.Outcome) -> None:
        self.events.extend(outcome.events)
        self.has_replays |= outcome.is_replay
        answer = outcome.response
        if isinstance(answer, Rejection):
            self.rejected_transactions.append(
                RejectedTransaction(
                    transaction=transaction,
                    reason=answer.reason,
                    version=answer.version,
                )
            )
        else:
            self.applied_transactions.append(transaction)
            if answer.draft:
                self.beside_transactions.append(transaction)


@final
class Stillborn:
    """Entries whose queued create was refused.

    New with queued creates: everything later in the outbox that names one
    would otherwise be adjudicated against an entry that does not exist,
    turning one real failure into a cascade of confusing secondary ones.
    """

    def __init__(self) -> None:
        self._ids: set[UUID] = set()

    def __contains__(self, request: SubmittedRequest) -> bool:
        # A snapshot is of the workspace, whichever id it was sent under, and
        # is kept of the files that are here (`records.differences_in`).
        return not isinstance(request, (Snapshot, Execute)) and request.id in self._ids

    def note(self, request: SubmittedRequest, outcome: service.Outcome) -> None:
        if isinstance(request, Create) and outcome.response.rejected:
            self._ids.add(request.id)


async def _refuse_unattempted(
    submission: service.Submission, request: SubmittedRequest
) -> service.Outcome:
    """Refused without being judged -- and recorded all the same.

    This is the one refusal that never reaches `adjudicate`, and for a while
    it was therefore the one that kept nothing. That was the worst possible
    place to lose work: replay is the path a queue comes home by, so a single
    refused create silently discarded every keystroke queued behind it.
    """
    return await service.decline(submission, request, Refusal.CREATE_REFUSED)


async def names_somebody_elses(submission: service.Submission, request: SubmittedRequest) -> bool:
    """Whether a request names bytes that it wasn't sent with and that are in
    somebody else's workspace: this one neither has them nor was sent them.

    Bytes nobody has are nobody else's, and are not looked at here: uploaded
    before uploads were recorded (`store`), or never, which is `service`'s to
    refuse."""
    content = getattr(request, "content", None)
    if not isinstance(content, BinaryBody):
        return False
    session = submission.session
    if await is_blob_referenced(session, submission.workspace, content.hash):
        return False
    for table in (BlobContent, RefusedBlob, LooseBlob):
        if (await session.exec(select(table.id).where(col(table.hash) == content.hash).limit(1))).first() is not None:
            return True
    return False


async def judge(submission: service.Submission, request: SubmittedRequest) -> service.Outcome:
    """`service.adjudicate`, for a request from outside. A hash is no secret,
    and naming one would otherwise be a way to read the bytes: once a file
    here is made of them, `fetch_blob` serves them here. A copy made in this
    process (`clone`) names what its maker may read, and doesn't come this way."""
    if await names_somebody_elses(submission, request):
        return await service.decline(submission, request, Refusal.BYTES_NEVER_STORED)
    return await service.adjudicate(submission, request)


async def reconcile(
    submission: service.Submission, outbox: list[SubmittedRequest]
) -> Reconciliation:
    """An outbox applied in counter order.

    Nothing rewrites the tokens a client presented: it minted them, so it
    already knows what its own queued work produces and chained accordingly.
    """
    reconciliation = Reconciliation()
    stillborn = Stillborn()
    for request in outbox:
        outcome = (
            await _refuse_unattempted(submission, request)
            if request in stillborn
            else await judge(submission, request)
        )
        stillborn.note(request, outcome)
        reconciliation.record(request.transaction, outcome)
    return reconciliation


async def mint_token(
    session: AsyncSession, submission: service.Submission
) -> str:
    """Bound to the position this snapshot was taken at, so the stream that
    claims it replays exactly the changes the snapshot does not show.

    The workspace's position as this transaction holds it locked
    (`stream.Positions`): every position below it is committed or is being
    committed by this very transaction, and nothing can take the next one
    until this commits. So it is exactly what the snapshot alongside it
    shows: no gap, no repeat.
    """
    # Those nobody claimed: a page closed before its stream opened.
    await session.exec(
        delete(StreamToken).where(
            col(StreamToken.workspace_id) == submission.workspace, col(StreamToken.expires_at) < func.now()
        )
    )
    token = secrets.token_hex(nbytes=16)
    session.add(
        StreamToken(
            token=token,
            user_id=submission.user,
            workspace_id=submission.workspace,
            position=submission.positions.at,
            expires_at=now() + TOKEN_TTL,
        )
    )
    return token


async def claim_token(
    session: AsyncSession, workspace_id: UUID, token: str
) -> tuple[int, UUID]:
    """The position the token was bound to, and whose it was.

    Single-use by construction: the claim and the lookup are one statement,
    so two racing connects produce exactly one winner."""
    connection = await session.connection()
    row = (
        await connection.execute(
            delete(StreamToken)
            .where(
                col(StreamToken.token) == token,
                col(StreamToken.workspace_id) == workspace_id,
                col(StreamToken.expires_at) > func.now(),
            )
            .returning(col(StreamToken.position), col(StreamToken.user_id))
        )
    ).first()
    await session.commit()
    if row is None:
        raise HTTPException(401, "invalid or spent token")
    return row[0], row[1]


# -- the two units of work every write is one of ------------------------------------


@asynccontextmanager
async def open_submission(
    backend: Backend,
    controller: WorkspaceController,
    user_id: UUID,
    writable: bool = True,
    bodies: Iterable[TextBody | BinaryBody | None] = (),
    origin: Origin | None = None,
) -> AsyncGenerator[service.Submission]:
    """The workspace is not checked for existence here. The host's dependency
    already said this user may reach it; re-deciding that would be this
    package overreaching, and a workspace id it never issued fails on the
    foreign key -- which is the database telling the host what it knew.

    HOW LONG IT HOLDS the workspace is bounded (`limits`): a limit tripping
    anywhere inside, the lock's own wait included, rolls the unit of work
    back and raises `limits.WorkspaceBusy`, answered 503.

    `bodies`: the contents the unit of work will judge. The binary ones'
    bytes are looked for in the blob store HERE, before the lock -- in
    production that is a call to S3, which has no business inside it. Bytes
    are never deleted, so bytes found now are still there when judged.

    `origin`: where what is written comes from, when the server is the writer
    and no person's request is (`service.Submission.origin`).
    """
    stored = await _stored_blobs(backend, bodies)
    with limits.told_as_busy():
        async with backend.database.session() as session:
            await limits.bound_the_hold(session)
            # FIRST, before anything is read: the lock is what makes every read
            # below come after the previous writer's commit, in any process.
            positions = await Positions.lock(
                session, controller.workspace_id, backend.schema.stream
            )
            yield service.Submission(
                schema=backend.schema,
                session=session,
                workspace=controller.workspace_id,
                user=user_id,
                blobs=backend.blobs,
                errands=backend.errands,
                positions=positions,
                writable=writable,
                pinned_names=await backend.watcher.list_pinned(session, controller.workspace_id),
                stored_blobs=stored,
                origin=origin,
            )


async def _stored_blobs(
    backend: Backend, bodies: Iterable[TextBody | BinaryBody | None]
) -> frozenset[str]:
    digests = {body.hash for body in bodies if isinstance(body, BinaryBody)}
    held = await asyncio.gather(*(backend.blobs.holds(digest) for digest in digests))
    return frozenset(digest for digest, is_held in zip(digests, held) if is_held)


def _bodies(requests: Iterable[SubmittedRequest]) -> list[TextBody | BinaryBody | None]:
    return [getattr(request, "content", None) for request in requests]


async def initialize_within(
    backend: Backend,
    controller: WorkspaceController,
    user_id: UUID,
    body: InitializeRequest,
    writable: bool = True,
) -> tuple[InitializeResponse, list[CommittedEvent]]:
    """ONE database transaction: adjudicate the outbox in order, settle names,
    snapshot, and mint the position-bound token together. Splitting it apart
    kills the no-flicker and no-gap guarantees silently."""
    async with open_submission(
        backend, controller, user_id, writable, bodies=_bodies(body.outbox)
    ) as submission:
        reconciliation = await reconcile(submission, body.outbox)
        # Before the snapshot, so it shows the names that settled.
        reconciliation.events.extend(await service.settle(submission))
        response = await _snapshot_and_token(backend, submission, reconciliation)
        events = reconciliation.events
        if reconciliation.has_replays and not events:
            events = await _tell_again(backend, submission)
        await submission.commit()
        return response, events


async def _snapshot_and_token(
    backend: Backend, submission: service.Submission, reconciliation: Reconciliation
) -> InitializeResponse:
    session = submission.session
    await session.flush()
    return InitializeResponse(
        token=await mint_token(session, submission),
        entries=await service.snapshot(backend.schema, session, submission.workspace),
        applied_transactions=reconciliation.applied_transactions,
        beside_transactions=reconciliation.beside_transactions,
        rejected_transactions=reconciliation.rejected_transactions,
    )


async def apply_within(
    backend: Backend,
    controller: WorkspaceController,
    user_id: UUID,
    request: SubmittedRequest,
    writable: bool = True,
) -> tuple[service.Outcome, list[CommittedEvent]]:
    async with open_submission(
        backend, controller, user_id, writable, bodies=_bodies([request])
    ) as submission:
        outcome = await judge(submission, request)
        events = [*outcome.events, *await service.settle(submission)]
        if outcome.is_replay and not events:
            events = await _tell_again(backend, submission)
        await submission.commit()
        return outcome, events


async def _tell_again(backend: Backend, submission: service.Submission) -> list[CommittedEvent]:
    """The last thing committed in this workspace, for its streams and its
    watcher, after a request that turned out to have been applied before.

    That is the request again of a client that got no answer. The commit may
    have landed and its own answer been lost, as when the connection to the
    database drops: then nobody was told of it, and a classmate went on with the
    old file. A stream that has it drops it by its position. One that hasn't
    reads everything between from the logs (`follow`), which is why the last one
    does for all of them."""
    return await backend.schema.stream.at(submission.session, submission.workspace, submission.positions.at)


async def clone_within(
    backend: Backend, controller: WorkspaceController, user_id: UUID, source: UUID, origin: Origin = Origin.PROGRAM
) -> tuple[CloneResult, list[CommittedEvent]]:
    """ONE database transaction, in the TARGET's controller, for the same
    reason Initialize is one: what is being appended is a tree, and a tree
    half-appended is a workspace holding folders whose contents never arrived.

    The source is only read, and reads do not go through its controller.
    Holding both would be two locks in an order nothing agrees on, and a
    workspace cloning itself would deadlock on the first one.
    """
    async with open_submission(backend, controller, user_id, origin=origin) as submission:
        clone_result, events = await cloning.copy_into(submission, source)
        await submission.commit()
        return clone_result, events


async def place_within(
    backend: Backend,
    controller: WorkspaceController,
    user_id: UUID,
    targets: Mapping[placing.Segments, placing.Content],
    prune: bool,
    overwrite: bool,
    copied_from: UUID | None,
    origin: Origin = Origin.PROGRAM,
) -> tuple[PlacementResult, list[CommittedEvent]]:
    """ONE database transaction, like Initialize and like a clone: what is
    being appended is a tree, and a tree half-appended is a workspace holding
    folders whose contents never arrived."""
    bodies = [content for content in targets.values() if isinstance(content, BinaryBody)]
    async with open_submission(backend, controller, user_id, bodies=bodies, origin=origin) as submission:
        placement, events = await placing.place_into(
            submission, targets, prune=prune, overwrite=overwrite, copied_from=copied_from
        )
        await submission.commit()
    for entry, position, text in placing.find_created_texts(placement, events, targets):
        backend.schema.text.keep_committed(entry, position, text)
    return placement, events


async def content_response(
    backend: Backend, session: AsyncSession, content_row: TextContent | RefusedText
) -> Response:
    """The same answer whether this write landed or not (`blob_response` for bytes).

    The version a refused write reports is its TRANSACTION, not the surrogate
    key of the row keeping it: the transaction is the only name the client
    ever knew it by, and a refusal never became a token anyone can present.
    """
    if isinstance(content_row, RefusedText):
        body = TextContentResponse(
            content=await refusals.text_of(session, backend.schema.text, content_row),
            version=content_row.transaction,
        )
        return JSONResponse(
            body.model_dump(mode="json"), headers={"ETag": str(content_row.transaction)}
        )
    body = TextContentResponse(
        # `read_committed` and not `at`: everything reaching here was resolved
        # out of a read session, so it has landed -- and this is the route
        # a client replaying a backlog hits once per version it missed,
        # which is the whole reason reconstructions are worth keeping.
        content=await backend.schema.text.read_committed(
            session, content_row.entry_id, content_row.position
        ),
        version=content_row.id,
    )
    return JSONResponse(
        body.model_dump(mode="json"), headers={"ETag": str(content_row.id)}
    )


async def blob_response(backend: Backend, digest: str, mime: str, etag: str) -> Response:
    """The bytes, or 410 Gone when the store no longer has them.

    The row survives when a store loses a blob, so the client asks for
    something the server once had. Gone, with the file's own mime and no
    body, lets a viewer say so instead of hanging on "Opening ..." -- and
    gives nothing that could be mistaken for the file to a kernel or a
    download. No ETag, so the answer is not cached once the bytes are back.
    """
    try:
        return await stream_blob(backend, digest, mime, {"ETag": etag, "X-Content-Hash": digest})
    except FileNotFoundError:
        return Response(
            status_code=410,
            media_type=mime,
            headers={"X-Content-Hash": digest, "X-Blob-Missing": "true"},
        )


async def stream_blob(backend: Backend, digest: str, mime: str, headers: dict[str, str]) -> Response:
    """The bytes, as fast as whoever asked takes them, and never all in memory."""
    size, pieces = await backend.blobs.stream(digest)
    return StreamingResponse(pieces, media_type=mime, headers={**headers, "Content-Length": str(size)})


async def is_blob_referenced(session: AsyncSession, workspace_id: UUID, digest: str) -> bool:
    """Whether any write in this workspace points at these bytes, or they were
    sent to it.

    The blob store is shared across the deployment, so this -- not the store
    -- is what scopes a read to a workspace. `hash` is indexed, and the join
    to entries is what makes the answer this workspace's rather than anyone's.
    """
    referencing_query = (
        select(BlobContent)
        .join(Entry, col(Entry.id) == col(BlobContent.entry_id))
        .where(
            col(Entry.workspace_id) == workspace_id, col(BlobContent.hash) == digest
        )
    )
    if (await session.exec(referencing_query)).first() is not None:
        return True

    # A write that was REFUSED names these bytes too, and they are the only
    # copy of what somebody uploaded. Reachable through `content` by its
    # transaction already; this is the other door onto the same bytes, and the
    # two disagreeing is how one of them ends up serving a 404 for something
    # the other hands over. Not one refused for naming bytes nobody sent here.
    refused_query = select(RefusedBlob).where(
        col(RefusedBlob.workspace_id) == workspace_id,
        col(RefusedBlob.hash) == digest,
        col(RefusedBlob.reason) != Refusal.BYTES_NEVER_STORED,
    )
    if (await session.exec(refused_query)).first() is not None:
        return True

    # Bytes the workspace keeps without a file: a whiteboard's pictures, the
    # tutor's figures. And every file it was sent. See `LooseBlob`.
    loose_query = select(LooseBlob).where(
        col(LooseBlob.workspace_id) == workspace_id, col(LooseBlob.hash) == digest
    )
    return (await session.exec(loose_query)).first() is not None


def declared_size(request: Request) -> int | None:
    """A Store sends Content-Length. Without one, the body's size is unknown
    until it has been buffered -- which is the thing a limit exists to stop."""
    content_length = request.headers.get("content-length")
    return None if content_length is None else int(content_length)


# -- the stream -----------------------------------------------------------------------


def format_event(event_payload: dict[str, Any]) -> str:
    return f"data: {json.dumps(event_payload)}\n\n"


def format_notice(notice: Notice) -> str:
    """A notice, as an event of its own name: a client reading only unnamed
    events, which are changes to files, never mistakes one for a change."""
    return f"event: {notice.event}\n{format_event(notice.payload)}"


HEARTBEAT = ": hb\n\n"

RELEASE_SECONDS = 0.02
"""How soon a heartbeat follows the last thing a stream said. Safari's engine
can hold what came last until something more does, and a change to a file, or a
call the tutor waits on, would be as late as the next ordinary heartbeat."""


async def follow(
    backend: Backend,
    workspace_id: UUID,
    after: int,
    queue: asyncio.Queue[StreamItem],
    may_stay: Callable[[], Awaitable[bool]],
    read_notices: Callable[[], Awaitable[Sequence[Notice]]] | None = None,
) -> AsyncIterator[str]:
    """Replay what the token's position missed, then what `read_notices` says
    stands now (where each watched file does), then follow live, for as
    long as `may_stay` says the person may still be in the workspace.

    Subscribing happens before the replay reads, so an event committed in
    between lands in both -- and the position cursor drops the duplicate.
    A notice has no position and is sent as it comes. One told between the
    subscribing and `read_notices`'s read is sent after it, saying the same or
    newer; the client keeps the state checked last.

    ASKED ONCE A HEARTBEAT. The token was checked when the stream connected,
    and a stream may stay open for hours; somebody who has since lost the
    workspace (taken out of the course, a guest whose link was turned off)
    has the stream ended at the next heartbeat, whether it was idle or busy.

    The first heartbeat after anything said comes at once (`RELEASE_SECONDS`).

    A POSITION THAT WAS SKIPPED IS READ FROM THE LOGS. Positions are dense, so
    one is missing when its commit landed and nobody was told (`_tell_again`),
    or was another process's.
    """
    cursor = after
    async with backend.database.session() as session:
        replay = await backend.schema.stream.since(session, workspace_id, after)
    for emission in replay:
        cursor = emission.position
        yield format_event(emission.event.payload())
    for notice in [] if read_notices is None else await read_notices():
        yield format_notice(notice)
    loop = asyncio.get_running_loop()
    checked_at = loop.time()
    pause = RELEASE_SECONDS
    while True:
        if loop.time() - checked_at >= backend.heartbeat_seconds:
            if not await may_stay():
                return
            checked_at = loop.time()
        try:
            emission = await asyncio.wait_for(queue.get(), pause)
        except asyncio.TimeoutError:
            yield HEARTBEAT
            pause = backend.heartbeat_seconds
            continue
        pause = RELEASE_SECONDS
        if isinstance(emission, Notice):
            yield format_notice(emission)
            continue
        missed: Sequence[CommittedEvent] = []
        if emission.position > cursor + 1:
            async with backend.database.session() as session:
                missed = await backend.schema.stream.since(session, workspace_id, cursor)
        for told in (*missed, emission):
            if told.position > cursor:
                cursor = told.position
                yield format_event(told.event.payload())


# -- the router, and the work behind it ------------------------------------------------
#
# `place` and `clone` are module-level functions as well as (for `place`) the
# work behind a route. A consumer in this process -- an assistant assembling
# the files a user can see, a job writing a file on somebody's behalf -- calls
# the function instead of making an HTTP request to itself, which is the same
# work without the serialization, the socket, or a second copy of its own auth.
#
# THE ONE DIFFERENCE from calling over HTTP is who says which user. Over the
# wire that is `authorize_workspace_access`, run by FastAPI from the request;
# called directly it is an argument, because there is no request to read it
# from. That is exactly the decision an in-process caller has to make on
# purpose, and making it an argument is what stops it being made by default.


@asynccontextmanager
async def lifespan(_app: FastAPI):
    """Refuse to start split, build the backend, and put its controllers down
    at shutdown.

    Built here so that a blob store that cannot be reached stops the app from
    starting, as it did when the backend was built at import; a request that
    arrives without this having run (a test client that skips lifespans)
    builds it on first use instead. The database is the app's, so `main.py`
    disconnects it; this router puts down only what is its own, if the backend
    was ever built: its controllers and its watcher.
    """
    refuse_to_split_the_brain()
    _ = get_backend()
    yield
    if is_built():
        await get_backend().registry.shutdown()
        await get_backend().watcher.wait_until_settled()
        await get_backend().errands.wait_until_done()


router = APIRouter(prefix="/wsfs", lifespan=lifespan)


@asynccontextmanager
async def hold_controller(
    backend: Backend, workspace_id: UUID
) -> AsyncGenerator[WorkspaceController]:
    """The workspace's controller, held for the whole submission."""
    async with backend.registry.visit(workspace_id) as controller:
        yield controller


async def clone(
    *, source: UUID, target: UUID, user: UUID
) -> CloneResult:
    """Copy one workspace's live tree into another.

    Every file and folder the source can still see, appended to the target as
    ordinary creates, and a row per copy saying where it came from.

    DELIBERATELY NOT A ROUTE. Every route here asks `authorize` one question --
    may this caller reach THIS workspace -- and a clone needs two answers about
    two workspaces, read from one and written to the other. A dependency shaped
    around a single path parameter cannot give both, and a route that took the
    other workspace in its body would be asking the caller to name a workspace
    nobody checked they may read. So the permission question stays where the
    workspaces come from: the consumer that already knows why it is cloning.

    `user` is who this is done on behalf of: every create it writes is
    attributed to them, and so is every clone record. NOTHING HERE CHECKS
    THEM -- see above.
    """
    backend = get_backend()
    async with hold_controller(backend, target) as controller:
        clone_result = await controller.submit(
            lambda: clone_within(backend, controller, user, source)
        )
    return clone_result


async def place(
    *,
    workspace: UUID,
    files: Mapping[str, placing.Content],
    user: UUID,
    prune: bool = False,
    overwrite: bool = True,
    copied_from: UUID | None = None,
    origin: Origin = Origin.PROGRAM,
) -> PlacementResult:
    """Make a workspace hold these files, at these paths, with this text.

    THE WHOLE OF IT, unlike `clone`, which has no route at all. One workspace
    is named, so `authorize` answers for it perfectly well, and the additive
    half of this -- `overwrite=False`, no `prune` -- is `POST
    /workspaces/{id}/files` (see `add_files`), because a client logged in on
    behalf of a user adding files to that user's workspace is an ordinary
    thing to mean.

    WHAT THE ROUTE DOES NOT EXPOSE is the other two arguments, and they are
    the reason this stayed in-process for as long as it did. Every write a
    CLIENT makes says what it thought it was replacing; an overwrite here
    presents no token for text somebody may have open, and `prune` deletes
    every path the call did not name. Together they are "make it so", which is
    a thing a host may mean and a browser may not -- so they are reachable
    only by calling this, and never by asking for them in a body.

    `files` maps a `/`-separated path to the text it should hold, or to
    bytes already in the blob store (`BinaryBody`, by hash: a copy of
    another file's). Folders along the way are created as needed and reused
    when they are already there.

    DECLARATIVE, and therefore worth calling twice: a path already holding
    exactly that text is left completely alone -- no transaction, no
    position, no event -- so a second call with the same argument is free
    and silent.

    `prune` deletes every live entry these paths did not name, which is
    what turns "put these files here" into "make the workspace look like
    this". Off by default because it is the one thing here that destroys
    something.

    `overwrite=False` withholds the right to CHANGE text: a path already
    holding something different is refused `PATH_OCCUPIED` and left
    exactly as it was, while every other path still lands. It does not
    withhold the silent case -- a path already holding that exact text is
    still `UNCHANGED` -- so an additive call is as repeatable as any
    other. This is the shape the route uses.

    `copied_from` is the workspace the caller READ these texts from, on behalf
    of somebody who may read it, and lets this one read the pictures and
    figures they name there (`cloning.carry_loose_blobs`). Never for text that
    came from anywhere else, and so never over the route.

    `user` is who this is done on behalf of, and nothing here checks them.
    Over the route it is `authorize` that says who; called directly it is
    this argument, which is the one difference between the two doors.

    `origin` is where every version this makes says it came from: a program
    for what the system writes by itself or on an admin's settings, the tutor
    for what it writes, and `write` where a person asked for these very files
    (`add_files`).

    A file people may be typing in is written like any other, whether the
    documents' host is there or not: the host makes the change in what they
    have open when it can (`documents.wait_for_merge`).

    Raises `place.Unusable`, before writing anything, for a call that
    cannot be satisfied at all: a path that is not a path, one path given
    twice, or one path asked to be both a file and the folder above
    another. What the WORKSPACE declines comes back in `PlacementResult.refused_paths`.
    """
    backend = get_backend()
    targets = placing.parse_files(files)  # raises before the controller is taken
    async with hold_controller(backend, workspace) as controller:
        placement = await controller.submit(
            lambda: place_within(backend, controller, user, targets, prune, overwrite, copied_from, origin)
        )
    return placement


async def revise(
    *,
    workspace: UUID,
    path: str,
    edit: Callable[[str | None], str],
    user: UUID,
    origin: Origin = Origin.PROGRAM,
) -> PlacementResult:
    """Write a file with what `edit` makes of its current text: None when
    nothing is there (or bytes, or a folder), which it may refuse by raising.

    `place` with the read inside, and that is the point. Reading a file and
    then placing its edited text is two steps another writer can come between,
    and the second step would write over them; here the read and the write
    are one unit of work in the workspace's controller, which serializes the
    workspace's writes, so an edit always edits what it read. An exception
    from `edit` writes nothing and is raised from here.

    In-process only, like `place`'s overwrite: it presents no token a client
    saw. `user` is who this is done on behalf of, and nothing checks them.
    `origin` is as `place`'s. Raises `place.Unusable` for a path that is not
    one.
    """
    backend = get_backend()
    target = placing.segments(path)
    async with hold_controller(backend, workspace) as controller:
        placement = await controller.submit(
            lambda: revise_within(backend, controller, user, target, edit, origin)
        )
    return placement


async def revise_within(
    backend: Backend,
    controller: WorkspaceController,
    user_id: UUID,
    target: placing.Segments,
    edit: Callable[[str | None], str],
    origin: Origin = Origin.PROGRAM,
) -> tuple[PlacementResult, list[CommittedEvent]]:
    async with open_submission(backend, controller, user_id, origin=origin) as submission:
        paths = placing.held_paths(
            await backend.schema.tree.nodes(submission.session, controller.workspace_id)
        )
        node = paths.get(target)
        now = (
            None
            if node is None or node.is_folder
            else await placing.text_of(backend.schema, submission.session, node)
        )
        text = edit(now)
        placement, events = await placing.place_into(submission, {target: text})
        await submission.commit()
        return placement, events


async def remove(*, workspace: UUID, path: str, user: UUID) -> str | None:
    """Delete the file, or the folder and everything in it, at this path.

    In-process only, like `place`'s `prune`, and for the same reason: it
    presents the tokens it read rather than ones a client saw, so it is "delete
    whatever is there now" -- a thing a host may mean on somebody's behalf
    (the tutor tidying its own notes) and a browser may not.

    Answers None once it is gone, or why not: nothing at that path, or the
    workspace refusing a delete. Raises `place.Unusable` for a path that is
    not one. `user` is who this is done on behalf of, and nothing checks them.
    """
    backend = get_backend()
    target = placing.segments(path)
    async with hold_controller(backend, workspace) as controller:
        return await controller.submit(
            lambda: remove_within(backend, controller, user, target)
        )


async def remove_within(
    backend: Backend,
    controller: WorkspaceController,
    user_id: UUID,
    target: placing.Segments,
) -> tuple[str | None, list[CommittedEvent]]:
    """One deletion, of what is at the path. A folder takes what is in it
    along, as it does when a person deletes it, so that bringing it back
    brings all of it back (`contract.Undelete`)."""
    async with open_submission(backend, controller, user_id) as submission:
        paths = placing.held_paths(
            await backend.schema.tree.nodes(submission.session, controller.workspace_id)
        )
        node = paths.get(target)
        if node is None:
            return f"nothing is at {placing.join_path(target)}", []
        outcome = await service.adjudicate(
            submission,
            Delete(
                transaction=mint(),
                id=node.id,
                seen_versions=SeenVersions(
                    name_version=node.name_version,
                    parent_version=node.parent_version,
                    deleted_version=node.deleted_version,
                    content_version=node.content_version,
                ),
            ),
        )
        if isinstance(outcome.response, Rejection):
            await submission.session.rollback()
            return outcome.response.reason, []
        await submission.commit()
        return None, outcome.events


@router.post(
    "/workspaces/{workspace_id}/initialize", response_model_exclude_none=True
)
async def initialize(
    workspace_id: Annotated[UUID, APIPath()],
    body: Annotated[InitializeRequest, Body()],
    reach: Reach = Depends(authorize_workspace_reach),
    backend: Backend = Depends(backend_dependency),
) -> InitializeResponse:
    """A reader is answered like anybody else: their queued changes come
    back refused (`Refusal.READ_ONLY`), their snapshots are recorded."""
    async with hold_controller(backend, workspace_id) as controller:
        return await controller.submit(
            lambda: initialize_within(backend, controller, reach.user_id, body, reach.writable)
        )


@router.post("/workspaces/{workspace_id}/transactions")
async def transact(
    workspace_id: Annotated[UUID, APIPath()],
    body: Annotated[SubmittedRequest, Body()],
    reach: Reach = Depends(authorize_workspace_reach),
    backend: Backend = Depends(backend_dependency),
) -> Response:
    """A change from somebody who may only read is refused, 409 with
    `Refusal.READ_ONLY`, as a change the workspace can't take is."""
    async with hold_controller(backend, workspace_id) as controller:
        outcome = await controller.submit(
            lambda: apply_within(backend, controller, reach.user_id, body, reach.writable)
        )
    return JSONResponse(
        outcome.response.model_dump(mode="json", exclude_none=True),
        status_code=409 if outcome.response.rejected else 200,
    )


@router.post("/workspaces/{workspace_id}/files")
async def add_files(
    workspace_id: Annotated[UUID, APIPath()],
    body: Annotated[PlacementRequest, Body()],
    user: UUID = Depends(authorize_workspace_write),
) -> PlacementResult:
    """Add these files, at these paths, with this text.

    THE ADDITIVE HALF of `place`, and the only half with a URL. A client
    logged in on behalf of a user putting files into that user's workspace
    is an ordinary thing to mean, and having to walk the tree, mint an id
    per folder and chain CAS tokens by hand to say it is a tax on saying
    something harmless. What it may NOT mean is the rest of `place`:
    `overwrite=False` is passed here and not read from the body, and
    `prune` has no field at all -- so nothing arriving over this route can
    change text it did not write or delete anything whatsoever.

    A path already holding something else is refused, per path, rather
    than written over, and everything that had nowhere to conflict still
    lands. That is the same shape every other refusal in this package has
    and the reason this answers 200 with a list rather than 409 with
    nothing: one occupied path is a fact about the workspace, not a
    malformed call.

    REPEATABLE, like the function behind it. A path already holding
    exactly this text is `unchanged` -- no transaction, no event, no
    flicker for anybody with the file open -- so a client that cannot tell
    whether its last attempt landed can simply send it again.

    400, and only 400, for `place.Unusable`: a path that is not a path,
    one path spelled two ways, or one path asked to be both a file and the
    folder above another. That is the CALL being wrong, it is caught
    before anything is written, and a workspace half-described by it would
    be a state nobody asked for.
    """
    try:
        placement = await place(
            workspace=workspace_id,
            files=body.files,
            # From the request, never from the body. Over the wire this is
            # the whole of who is acting; the argument exists for the
            # in-process caller that has no request to read it from.
            user=user,
            prune=False,
            overwrite=False,
            # A person asked for these files themselves, as with an upload.
            origin=Origin.WRITE,
        )
    except placing.Unusable as unusable:
        raise HTTPException(400, str(unusable)) from unusable
    return placement


async def store_bytes(
    backend: Backend, storer: Storer, workspace_id: UUID, digest: str, purpose: str, request: Request
) -> Response:
    """Store the body under `digest` and record it as this workspace's, or say
    why not in words the page shows (`reason`).

    The body is checked also when the store holds those bytes already, from
    somebody else: sending them is what shows that whoever names the hash has
    them, and so may read them here. They count toward the day's allowance
    only when they are new, since only then do they take room."""
    size = declared_size(request)
    if size is None or size > backend.max_blob_bytes:
        reason = f"A file can be {backend.max_blob_bytes // MB} MB at most."
        return JSONResponse({"rejected": True, "reason": reason}, 413)
    if await backend.blobs.holds(digest):
        async with receive(request.stream()) as upload:
            sound = upload.digest == digest
    elif (reason := storer.refusal(size)) is not None:
        return JSONResponse({"rejected": True, "reason": reason}, 413)
    else:
        sound = False
        try:
            async with receive(request.stream()) as upload:
                sound = await backend.blobs.store(digest, upload)
        finally:
            if not sound:
                storer.forget(size)
    if not sound:
        return JSONResponse({"rejected": True, "reason": "hash mismatch"}, 409)
    async with backend.database.session() as session:
        if purpose != A_FILE or not await is_blob_referenced(session, workspace_id, digest):
            session.add(
                LooseBlob(
                    workspace_id=workspace_id,
                    user_id=storer.user_id,
                    hash=digest,
                    purpose=purpose,
                    size=size,
                    mime=(request.headers.get("content-type") or "")[:128],
                )
            )
            await session.commit()
    return JSONResponse({"rejected": False})


A_FILE = "file"
"""The purpose of bytes sent for a write to name."""


@router.put("/workspaces/{workspace_id}/blobs/{digest}")
async def store(
    workspace_id: Annotated[UUID, APIPath()],
    digest: str,
    request: Request,
    storer: Storer = Depends(authorize_storing),
    backend: Backend = Depends(backend_dependency),
) -> Response:
    """The bytes of a file, sent before the write that names them. They are
    stored once for the deployment and named by their hash -- two workspaces
    holding the same file hold one copy -- and recorded as sent here, which is
    what lets a write here name them (`judge`).

    A READER MAY, within a day's allowance: the write naming these bytes is
    refused after them, and a refused write is kept with what it held."""
    return await store_bytes(backend, storer, workspace_id, digest, A_FILE, request)


@router.put("/workspaces/{workspace_id}/assets/{digest}")
async def store_asset(
    workspace_id: Annotated[UUID, APIPath()],
    digest: str,
    request: Request,
    purpose: str = "board",
    storer: Storer = Depends(authorize_storing),
    backend: Backend = Depends(backend_dependency),
) -> Response:
    """Bytes this workspace keeps without them being a file: stored like
    any blob, and recorded as the workspace's so `fetch_blob` serves them
    back. See `LooseBlob`.

    A reader's question carries pictures and a reader's run makes them; a
    picture pasted on a board (`board`) is a change to it, and a writer's."""
    if purpose == "board" and not storer.writable:
        raise HTTPException(403, READ_ONLY)
    return await store_bytes(backend, storer, workspace_id, digest, purpose[:32], request)


@router.get("/workspaces/{workspace_id}/blobs/{digest}")
async def fetch_blob(
    workspace_id: Annotated[UUID, APIPath()],
    digest: str,
    _: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> Response:
    """Served only to a workspace that WRITES these bytes somewhere.

    A hash is not a secret: it travels in `X-Content-Hash`, in every
    `BinaryBody`, and through any client that ever held the file. So
    knowing one buys nothing here -- the caller has to be someone the host
    lets into a workspace whose own content log names it.
    """
    async with backend.database.session() as session:
        is_referenced = await is_blob_referenced(session, workspace_id, digest)
    if not (is_referenced and await backend.blobs.holds(digest)):
        raise HTTPException(404, "no such blob")
    return await stream_blob(backend, digest, "application/octet-stream", {})


@router.get("/workspaces/{workspace_id}/entries/{entry_id}/content")
async def read_content(
    workspace_id: Annotated[UUID, APIPath()],
    entry_id: Annotated[UUID, APIPath()],
    content: UUID | None = None,
    beside: bool = False,
    user: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> Response:
    """Omitting `content` asks for the entry's newest.

    A `content` that was applied is that version of the file, to everybody.
    One that was not reads back only what the caller sent under it themselves
    (`resolve_content`): somebody else's draft is not read by its id, as it is
    not listed in the file's history. `beside` asks for what the caller had
    kept under it even where the id was applied for somebody else: a row of
    their history that was kept beside the file is read so."""
    async with backend.database.session() as session:
        content_row = await resolve_content(
            backend.schema, session, workspace_id, entry_id, content, user, beside=beside
        )
        if isinstance(content_row, (TextContent, RefusedText)):
            return await content_response(backend, session, content_row)
        version = content_row.transaction if isinstance(content_row, RefusedBlob) else content_row.id
        digest, mime = content_row.hash, content_row.mime
    # With the connection given back: the store is S3 in production, and while
    # it is slow a class opening pictures would hold every connection there is.
    return await blob_response(backend, digest, mime, str(version))


@router.get("/workspaces/{workspace_id}/entries/{entry_id}/history")
async def read_history(
    workspace_id: Annotated[UUID, APIPath()],
    entry_id: Annotated[UUID, APIPath()],
    before: datetime | None = None,
    limit: int = 10,
    user: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> History:
    """What this file has said, newest first.

    Scoped to the CALLER for everything except what the workspace
    accepted: a draft is work that reached nobody, so the author is the
    only person who has ever seen it, and listing somebody else's would
    publish typing they never shared.

    Paged by `before` rather than by an offset, because rows arrive while
    somebody is reading and an offset would show one twice or skip one.

    Each accepted version names who saved it, as the host shows a person:
    the watcher's `people`, which says the same of a watched file's versions.
    Nobody is named to a caller the host says is not told who people are
    here (`People.tells`).
    """
    async with backend.database.session() as session:
        people = backend.watcher.people
        if people is not None and not await people.tells(session, workspace_id, user):
            people = None
        versions, more = await history_of.of_entry(
            session,
            workspace_id,
            entry_id,
            user,
            before,
            max(1, min(limit, 100)),
            people=people,
        )
        return History(versions=versions, more=more)


@router.get("/workspaces/{workspace_id}/watched", response_model_by_alias=True)
async def list_watched_files(
    workspace_id: Annotated[UUID, APIPath()],
    _: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> list[WatchedState]:
    """The files of this workspace the app acts on (`watch.py`), each with
    its schema, the version in effect and what is wrong with the version it
    holds. Empty for a workspace with none."""
    async with backend.database.session() as session:
        return await backend.watcher.states(session, workspace_id)


@router.get("/workspaces/{workspace_id}/entries/{entry_id}/executions")
async def list_executions(
    workspace_id: Annotated[UUID, APIPath()],
    entry_id: Annotated[UUID, APIPath()],
    limit: int = 20,
    _: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> Executions:
    """What running this file has produced, newest first."""
    async with backend.database.session() as session:
        rows = await records.executions_of(
            session,
            workspace_id,
            entry_id,
            max(1, min(limit, 200)),
        )
        return Executions(
            executions=[
                ExecutionRecord(
                    transaction=row.id,
                    snapshot=row.snapshot,
                    entry=row.entry_id,
                    at=Occurrence(
                        minted_at=minted_at(row.id),
                        offset=row.utc_offset,
                        accepted_at=row.timestamp,
                    ),
                    outputs=row.outputs,
                    ok=row.ok,
                )
                for row in rows
            ]
        )


@router.get("/workspaces/{workspace_id}/snapshots/{snapshot_id}")
async def read_snapshot(
    workspace_id: Annotated[UUID, APIPath()],
    snapshot_id: Annotated[UUID, APIPath()],
    _: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> SnapshotRecord:
    """Which entries a snapshot named, and at which versions."""
    async with backend.database.session() as session:
        past = await records.workspace_at(session, backend.schema.tree, workspace_id, snapshot_id)
    files = past.files().values() if past is not None else ()
    return SnapshotRecord(
        snapshot=snapshot_id,
        entries=[SnapshotEntry(entry=one.id, **one.model_dump(exclude={"id"})) for one in files],
    )


@router.post("/workspaces/{workspace_id}/reconstruction")
async def reconstruct_entries(
    workspace_id: Annotated[UUID, APIPath()],
    body: ReconstructionRequest,
    user: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> ReconstructionResponse:
    """What the caller was looking at, from the transactions they wrote down.

    A POST because the question is a list, and a long one -- a snapshot of
    a whole workspace names four tokens per entry. Nothing is mutated.

    READ AS THE CALLER (`spent.Reader`): a token names what the workspace
    applied, or what the caller themselves had refused or kept beside. What
    somebody else had kept under a token is not read here, whoever asks: it
    reached nobody, and nothing in the app shows one person another's.

    The work is `reconstruct.reconstruct_filesystem`, which anything inside this
    process can call directly. An assistant assembling the files a user
    could see when they asked a question wants the same answer this
    returns, and should not have to make an HTTP request to itself for it.
    """
    async with backend.database.session() as session:
        return ReconstructionResponse(
            entries=await reconstruct.reconstruct_filesystem(
                session,
                backend.schema.text,
                workspace_id,
                body.entries,
                Reader(user=user),
            )
        )


@router.get(
    "/workspaces/{workspace_id}/stream",
    response_class=StreamingResponse,
    responses={
        200: {
            "model": StreamEvent,
            "content": {"text/event-stream": {}},
            "description": (
                "One `data:` line per event, in position order, and a"
                " `: hb` comment every heartbeat. Declared here because"
                " this payload is what a client's confirmed map is"
                " mutated by -- an undeclared one could not be generated."
                " Beside them, `event: watched_state` events, each a"
                " `WatchedState` without its schema: where a watched file"
                " stands, once for each as the stream opens and again"
                " whenever a check changes it."
            ),
        }
    },
)
async def stream_events(
    workspace_id: UUID,
    token: str,
    backend: Backend = Depends(backend_dependency),
) -> StreamingResponse:
    """The token is the credential here -- EventSource cannot carry a
    header, which is why it is single-use and position-bound."""
    # What its person may do in the workspace is asked again every heartbeat,
    # and the stream ends when that is nothing (`follow`). Said here rather than
    # above, which the generated client carries.
    async with backend.database.session() as session:
        after, user_id = await claim_token(session, workspace_id, token)
    queue: asyncio.Queue[StreamItem] = asyncio.Queue()

    level = await reach_now(workspace_id, user_id)

    async def is_allowed() -> bool:
        """The documents' host asks nobody: it goes by the token it was shown.
        Whoever may do something else now is taken out of its rooms, and comes
        back with another token or not at all."""
        nonlocal level
        before, level = level, await reach_now(workspace_id, user_id)
        if level != before:
            async with backend.database.reading() as session:
                open_files = await documents.list_of_workspace(session, workspace_id)
            for entry, name in open_files:
                backend.errands.close(name_room(entry, name), user_id)
        return level is not None

    async def read_notices() -> list[Notice]:
        async with backend.database.session() as session:
            return await backend.watcher.notices(session, workspace_id)

    async def follow_stream() -> AsyncIterator[str]:
        _ = await backend.registry.acquire_stream(workspace_id, queue)
        try:
            async for chunk in follow(backend, workspace_id, after, queue, is_allowed, read_notices):
                yield chunk
        finally:
            await backend.registry.release_stream(workspace_id, queue)

    return StreamingResponse(
        follow_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# -- documents ---------------------------------------------------------------------
#
# A file's Yjs document as it is stored (`documents.py`). The documents' host
# loads it from here and stores it here (`routes/internal_documents.py`), and a
# browser that can't reach the host opens it from here.


class NotText(Exception):
    """There is no such file, or it holds no text that can be read. It says
    which only of the second, for the host's log: nobody else is told."""


class OtherDocument(Exception):
    """The file's document is not the one that was named."""


class NotTheLoader(Exception):
    """Another host has loaded the document since this one did, or this one
    never has (`documents.claim`)."""


@dataclass(frozen=True)
class _TextFile:
    workspace: UUID
    version: UUID
    deleted: bool


async def _find_text_file(session: AsyncSession, entry_id: UUID) -> _TextFile:
    """Raises `NotText`."""
    row = (
        await session.exec(
            select(Head.workspace_id, Head.content_version, Head.deleted).where(
                col(Head.entry_id) == entry_id, col(Head.content_kind) == Kind.TEXT
            )
        )
    ).first()
    if row is None or row[1] is None:
        raise NotText
    return _TextFile(workspace=row[0], version=row[1], deleted=row[2])


async def _read_stored(backend: Backend, session: AsyncSession, entry_id: UUID, name: UUID) -> StoredDocument | None:
    """The file's document, if it is called that; None if it has none."""
    held = await documents.find_name(session, entry_id)
    if held is None:
        return None
    if held != name:
        raise OtherDocument
    try:
        return await documents.read(session, backend.schema.text, entry_id, name)
    except DamagedText as damage:
        _log.error("entry %s: its document can't begin: %s", entry_id, damage)
        raise NotText(f"its document can't begin: {damage}") from damage


async def load_document(backend: Backend, entry_id: UUID, name: UUID, loader: UUID | None = None) -> StoredDocument:
    """The file's document `name`, which begins now if the file has none and
    says what it did at `name`. Raises `NotText` and `OtherDocument`.

    `loader` IS THE HOST THAT LOADS IT, which has the document from now on and
    is the only one that may store it (`documents.claim`). That is written
    before the document is read, in one transaction. None for a page that
    opens the file without the host, which stores nothing here, and for a host
    that only asks what waits for a document it has (`routes.internal_documents.load`).

    The workspace is locked only for a document that begins: the host may be
    asked for something by whoever holds it."""
    async with backend.database.session() as session:
        file = await _find_text_file(session, entry_id)
        if loader is not None:
            await documents.claim(session, entry_id, name, loader)
        document = await _read_stored(backend, session, entry_id, name)
        await session.commit()
    if document is not None:
        return document
    if name != file.version:
        raise OtherDocument
    with limits.told_as_busy():
        async with backend.database.session() as session:
            await limits.bound_the_hold(session)
            _ = await Positions.lock(session, file.workspace, backend.schema.stream)
            file = await _find_text_file(session, entry_id)
            document = await _read_stored(backend, session, entry_id, name)
            if document is None:
                if name != file.version:
                    raise OtherDocument
                await documents.begin(session, entry_id, name)
            if loader is not None:
                await documents.claim(session, entry_id, name, loader)
            document = await _read_stored(backend, session, entry_id, name)
            await session.commit()
            assert document is not None
            return document


async def store_document(
    backend: Backend,
    entry_id: UUID,
    name: UUID,
    *,
    loader: UUID,
    state: bytes,
    text: str,
    revision: int,
    quiet: bool,
    absorbed: Collection[UUID] = (),
    wrote: UUID | None = None,
) -> tuple[list[HandedIn], UUID | None]:
    """Store what the host says of the file's document (`service.hold_document`,
    which says the rule: still the file's document, a newer revision, nothing
    waiting that it has not absorbed). A version this makes is a merge and has
    no author. `absorbed` are the updates (`HandedIn.key`) that this state has
    and `wrote` the one write, which are let go with it. Answers everything
    that waits after that. Told again of the newest version when the file says
    this already by the host's own doing (`_tell_again`): the answer to the
    store that made it so may have been lost, and the events with it. With
    that, the newest version that the document includes once it has all of
    those (`documents.find_included`), after whatever this store made. Raises
    `NotText` and `OtherDocument`, and `NotTheLoader` for a host that is not
    the last to have loaded the document (`loader`): nothing is changed then."""
    async with backend.database.reading() as session:
        file = await _find_text_file(session, entry_id)

    async def store_within() -> tuple[tuple[list[HandedIn], UUID | None], list[CommittedEvent]]:
        async with open_submission(backend, controller, NOBODY) as submission:
            held = await documents.find_name(submission.session, entry_id)
            if held != name:
                raise OtherDocument
            if not await documents.is_loaded_by(submission.session, entry_id, loader):
                raise NotTheLoader  # once it is known to be the file's document, and nothing is changed
            outcome = await service.hold_document(
                submission,
                entry_id,
                state=state,
                text=text,
                revision=revision,
                quiet=quiet,
                absorbed=absorbed,
                wrote=wrote,
            )
            waiting = await documents.list_updates(submission.session, entry_id, name)
            events = [] if outcome is None else outcome.events
            if outcome is not None and outcome.is_replay and not events:
                events = await _tell_again(backend, submission)
            await submission.session.flush()
            includes = await documents.find_included(submission.session, entry_id)
            await submission.commit()
            return (waiting, includes), events

    async with hold_controller(backend, file.workspace) as controller:
        return await controller.submit(store_within)


class Unreadable(Exception):
    """A version's text can't be read: it is damaged."""


async def merge_for_host(backend: Backend, entry_id: UUID, *, text: str, base: UUID, after: UUID) -> list[PlacedEdit]:
    """What the write that made the version `after` of `base` changes in the
    file's document, which says `text` now (`service.place_change`). Nothing is
    written, and no lock is held: versions never change.

    Raises `NotText` unless both are versions of this file's text, and
    `Unreadable` when either can't be read."""
    async with backend.database.reading() as session:
        rows = await session.exec(
            select(TextContent.id, TextContent.position).where(
                col(TextContent.entry_id) == entry_id, col(TextContent.id).in_([base, after])
            )
        )
        positions = {version: position for version, position in rows}
        if base not in positions or after not in positions:
            raise NotText
        try:
            before = await backend.schema.text.at(session, entry_id, positions[base])
            written = await backend.schema.text.at(session, entry_id, positions[after])
        except DamagedText as damage:
            raise Unreadable(str(damage)) from damage
    return await service.place_change(text, before, written)


NOBODY = UUID(int=0)
"""Whose unit of work the host's is. Nothing is stored under it: what the host
makes a version of has no author."""


@router.post("/workspaces/{workspace_id}/documents/{entry_id}")
async def open_document(
    workspace_id: Annotated[UUID, APIPath()],
    entry_id: Annotated[UUID, APIPath()],
    _: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> OpenedDocument:
    """A file's document as it is stored, with what browsers brought that waits
    for the documents' host: for a browser that can't reach the host.

    Not what was written whole over the file and waits for the host to merge
    it: only the host makes that of a document. `version` is then the one
    before the oldest such write, which is the newest that this document
    includes, and a save made on it is kept beside the file until the host has
    merged (`service._apply_save`)."""
    try:
        async with backend.database.reading() as session:
            file = await _find_text_file(session, entry_id)
            name = await documents.find_name(session, entry_id) or file.version
        if file.workspace != workspace_id or file.deleted:
            raise NotText
        document = await load_document(backend, entry_id, name)
    except (NotText, OtherDocument):  # the other: it got another just now
        raise HTTPException(404, "no such file of text in this workspace")
    return OpenedDocument(
        document=name,
        # Read with the document, in one statement (`documents.read`).
        version=document.includes or file.version,
        seed=document.seed,
        updates=[*filter(None, [document.state]), *filter(None, (one.update for one in document.updates))],
    )
