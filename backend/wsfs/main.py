"""The file system's router (`router`, at `/wsfs`), and the units of work behind it.

Every WRITE -- transactional requests and Initialize alike -- flows through the
workspace's controller: serialized per workspace, fanned out after commit.
READS (Content, blobs) bypass it; MVCC handles them.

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
import base64
import json
import logging
import os
import secrets
from collections.abc import (
    AsyncGenerator,
    AsyncIterator,
    Awaitable,
    Callable,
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
    BackgroundTasks,
    Body,
    Depends,
    FastAPI,
    HTTPException,
    Request,
    Response,
)
from fastapi import Path as APIPath
from fastapi.responses import JSONResponse, StreamingResponse
from sqlalchemy import bindparam, case, delete, func
from sqlalchemy.exc import DBAPIError
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.sqlmodel_utils.associations import now
from routes.dependencies import (
    READ_ONLY,
    Reach,
    authorize_workspace_access,
    authorize_workspace_reach,
    authorize_workspace_write,
    still_reaches,
)
from routes.storing import MB, Storer, authorize_storing
from utils.admission import Admission

from . import history as history_of
from . import records
from .minted import mint, minted_at
from . import clone as cloning
from . import place as placing
from . import reconstruct, refusals, service
from .backend import Backend, backend_dependency, is_built, get_backend
from .blobs import receive
from .clone import CloneResult
from .collaboration import RefusedUpdate, ServiceAway
from .keeper import Keeper, remember_base
from .place import PlacementResult
from .warming import WarmingQueue
from .watch import WatchedState
from .contract import (
    Acknowledgment,
    BinaryBody,
    TextBody,
    ClearedDrafts,
    Create,
    Delete,
    ExecutionRecord,
    Executions,
    History,
    InitializeRequest,
    InitializeResponse,
    Occurrence,
    PlacementRequest,
    ReconstructionRequest,
    ReconstructionResponse,
    Refusal,
    Rejection,
    RejectedTransaction,
    RoomStanding,
    RoomWholeness,
    StoredVersion,
    SeenVersions,
    SnapshotEntry,
    SnapshotRecord,
    StrandedDrafts,
    StreamEvent,
    SubmittedRequest,
    TextContentResponse,
    Write,
)
from .controller import Notice, StreamItem, WorkspaceController
from .models import (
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
from . import limits
from .resolve import resolve_content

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


@dataclass(frozen=True)
class RoomWrite:
    """A room's own write that landed as its file's content."""

    entry: UUID
    version: UUID
    state: bytes | None
    """What the document it was made from held (`Write.room_state`)."""


@dataclass
class Reconciliation:
    """Initialize's verdict on a presented outbox, in the order it was given."""

    applied_transactions: list[UUID] = field(default_factory=list)
    rejected_transactions: list[RejectedTransaction] = field(default_factory=list)
    events: list[CommittedEvent] = field(default_factory=list)
    stored: list[RoomWrite] = field(default_factory=list)
    """Each room's own write this outbox landed, in order:
    remembered with the commit and told to the keeper after it, as
    `apply_within` does for a single write, so no client has to send `/rooms/{entry}/stored` afterwards."""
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
        return request.id in self._ids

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
        if written := _room_write(request, outcome):
            reconciliation.stored.append(written)
    return reconciliation


async def mint_token(
    backend: Backend, session: AsyncSession, submission: service.Submission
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
    backend: Backend, session: AsyncSession, workspace_id: UUID, token: str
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
    are never deleted, so bytes found now are still there when judged."""
    stored = await _stored_blobs(backend, bodies)
    try:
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
                positions=positions,
                writable=writable,
                pinned_names=await backend.watcher.list_pinned(session, controller.workspace_id),
                stored_blobs=stored,
            )
    except DBAPIError as error:
        if (busy := limits.busy_from(error)) is not None:
            raise busy from error
        raise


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
        await _commit(backend, submission, reconciliation.stored)
        return response, events


async def _snapshot_and_token(
    backend: Backend, submission: service.Submission, reconciliation: Reconciliation
) -> InitializeResponse:
    session = submission.session
    await session.flush()
    return InitializeResponse(
        token=await mint_token(backend, session, submission),
        entries=await service.snapshot(backend.schema, session, submission.workspace),
        applied_transactions=reconciliation.applied_transactions,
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
        written = _room_write(request, outcome)
        await _commit(backend, submission, [written] if written else [])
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


async def _commit(
    backend: Backend, submission: service.Submission, stored: Sequence[RoomWrite]
) -> None:
    """Commit, and with it where the rooms stand that `stored` came from
    (see `_room_write`).

    One transaction for both. The standing was once written down after the
    commit: when that failed, the write was stored and its request was not
    answered, the retry was recognized and told nobody, and the room stood
    behind its own write."""
    keeper = backend.keeper
    for written in stored:
        _ = keeper.expect_own(str(written.entry), str(written.version))
    latest = {written.entry: written for written in stored}.values()
    for written in latest:
        await remember_base(submission.session, written.entry, written.version)
    try:
        await submission.session.commit()
    except BaseException:
        for written in latest:
            keeper.forget_standing(str(written.entry))
        raise
    for written in latest:
        keeper.stand_at(str(written.entry), str(written.version), written.state)


def _room_write(request: SubmittedRequest, outcome: service.Outcome) -> RoomWrite | None:
    """A room's own write that landed as content: the room stands at it now.

    Recorded with the write, in its transaction, rather than left to the
    client's later note. Between the two a settle would see the file ahead of the room's
    standing and carry the room's own change back into it. See
    `__tests__/stored.py`.

    Only a write applied NOW, which is one with events: a recognized replay was
    recorded when it first landed, and recorded again it would move the room's
    standing back past the writes that came after it.
    """
    if not (
        outcome.events
        and isinstance(request, Write)
        and request.shared
        and isinstance(outcome.response, Acknowledgment)
        and not outcome.response.draft
    ):
        return None
    return RoomWrite(entry=request.id, version=request.transaction, state=_read_state(request.room_state))


_LONGEST_STATE = 65_536
"""Characters of `Write.room_state` that are read: thousands of browsers' worth.
Reading one takes longer than its length, and everybody's saves wait for it."""


def _read_state(sent: str | None) -> bytes | None:
    """A hint that can't be read is none, and no reason to refuse what somebody typed."""
    if not sent or len(sent) > _LONGEST_STATE:
        return None
    try:
        return base64.b64decode(sent, validate=True)
    except ValueError:
        return None


async def clone_within(
    backend: Backend, controller: WorkspaceController, user_id: UUID, source: UUID
) -> tuple[CloneResult, list[CommittedEvent]]:
    """ONE database transaction, in the TARGET's controller, for the same
    reason Initialize is one: what is being appended is a tree, and a tree
    half-appended is a workspace holding folders whose contents never arrived.

    The source is only read, and reads do not go through its controller.
    Holding both would be two locks in an order nothing agrees on, and a
    workspace cloning itself would deadlock on the first one.
    """
    async with open_submission(backend, controller, user_id) as submission:
        clone_result, events = await cloning.copy_into(submission, source)
        await submission.session.commit()
        return clone_result, events


async def place_within(
    backend: Backend,
    controller: WorkspaceController,
    user_id: UUID,
    targets: Mapping[placing.Segments, placing.Content],
    prune: bool,
    overwrite: bool,
    copied_from: UUID | None,
) -> tuple[PlacementResult, list[CommittedEvent]]:
    """ONE database transaction, like Initialize and like a clone: what is
    being appended is a tree, and a tree half-appended is a workspace holding
    folders whose contents never arrived."""
    bodies = [content for content in targets.values() if isinstance(content, BinaryBody)]
    async with open_submission(backend, controller, user_id, bodies=bodies) as submission:
        placement, events = await placing.place_into(
            submission, targets, prune=prune, overwrite=overwrite, copied_from=copied_from
        )
        await submission.session.commit()
    for entry, position, text in placing.find_created_texts(placement, events, targets):
        # Not a file so large that keeping it would push others out.
        if len(text) <= WARM_AHEAD_MOST_CHARS:
            backend.schema.text.keep_committed(entry, position, text)
    return placement, events


WARMING_GATE = asyncio.Semaphore(8)
"""How many rooms are being filled at once, ACROSS THE PROCESS.

Filling one is three sequential calls to the collaboration server and about
two seconds, so a thousand-file clone done one at a time would take half an
hour, and done all at once would open a thousand connections to a service that
has an opinion about that. The number is not tuned: small enough to be polite,
and large enough that the wall clock is not the sum.

One semaphore rather than one per call, because the alternative bounds the
wrong thing. `warm_entries` is awaited inside `place` and inside a clone, so a
per-call gate lets N concurrent placements hold N times this many database
sessions -- while occupying N slots of the admission gate, which sizes its
reserve believing a slot costs about one connection. Five placements at once
would want some forty-five connections and the pool would empty with the gate
wide open.

Global, it is a fact the reserve in `utils.admission` can actually be sized
against.
"""


async def warm_entries(backend: Backend, entries: Sequence[UUID]) -> None:
    """Settle each of these files' rooms, the way the tree does when one is
    made or written.

    THE PATH BULK WORK SHOULD USE. A room that nobody filled costs the first
    person to open that file 1.7-2.3 seconds, once, forever -- and a clone
    makes every one of its files somebody's first open. Doing it here means
    nobody is waiting for it. For a file that was
    WRITTEN rather than created the room may already exist and be holding the
    old text, and this is the same call that tells it otherwise.

    FAILURES ARE SWALLOWED, and that is the whole of what they cost. The work
    is already committed; a room this could not settle is settled on the next
    open instead. Turning a collaboration server's bad minute into a failed
    clone would be trading something durable for something that is only ever
    an optimization.
    """
    async def fill(entry: UUID) -> None:
        async with WARMING_GATE:
            _ = await backend.keeper.ensure(str(entry))

    _ = await asyncio.gather(
        *(fill(entry) for entry in entries), return_exceptions=True
    )


WARM_AHEAD_MOST_CHARS = 256_000
"""The largest file `add_files` fills a room for ahead of time.

Above this a file is still placed, still readable by the kernel (which reads
content, never rooms), and still gets its room -- just on the first OPEN,
through `POST /rooms/{entry}/open`, like any room nobody warmed. What it does not
get is a room filled for every student whether or not anybody ever opens it.

The case this is for is test data shipped as starter files: a 7 MB JSON
fixture warmed ahead means 7 MB up to the collaboration server and back,
per student, for a file almost none of them will put in an editor. Ordinary
source files are a few kilobytes, two orders of magnitude under this.
"""


def worth_warming_ahead(placement: PlacementResult, files: Mapping[str, placing.Content]) -> list[UUID]:
    """`placement.files`, less those too large to fill rooms for speculatively,
    and bytes, which have no room.

    Sized from the request rather than read back: the caller already said what
    each path holds, and `PlacedEntry.path` is the same normalized spelling
    `place.parse_files` keys by, so the two meet exactly.
    """
    sizes = {
        placing.join_path(path): len(text) if isinstance(text, str) else WARM_AHEAD_MOST_CHARS + 1
        for path, text in placing.parse_files(files).items()
    }
    changed_files = set(placement.files)
    return [
        entry.entry
        for entry in placement.entries
        if entry.entry in changed_files and sizes.get(entry.path, 0) <= WARM_AHEAD_MOST_CHARS
    ]


def _is_answering() -> bool:
    """Whether people are waiting: more than one request is being answered, or
    waits to be. One is often the request that asks for the warming."""
    gate = Admission.latest
    return gate is not None and gate.in_flight > 1


WARMING_QUEUE = WarmingQueue(WARMING_GATE, _is_answering)


def warm_later(backend: Backend, entries: Sequence[UUID]) -> None:
    """`warm_entries`, without anybody waiting for it, and never while others
    wait for an answer: the rooms join the process's one queue (`warming.py`).

    SAFE TO DO LATE because opening a file never depends on this having
    happened: `Rooms.open` asks for the room before it attaches, always, and
    that is `keeper.check`, which fills a room nobody filled as `keeper.ensure`
    does here, behind the same per-entry lock. A file opened before its turn here is filled by the open; one opened
    mid-fill waits on the lock and then finds nothing to do. Either way the
    room is filled exactly once.

    NOT `BackgroundTasks`. Starlette runs those inside the request's
    middleware stack after the body is sent, so the admission slot would stay
    held for the whole fill -- seconds per file, for every student opening a
    problem set at once. Queued, the slot is returned with the response.
    What warming costs in connections is bounded process-wide by
    `WARMING_GATE` however it is started, which is what `RESERVED_CONNECTIONS` in the
    host's admission gate is sized against.

    LOST ON SHUTDOWN, and that costs nothing: the rooms it did not reach are
    filled on their first open, exactly as if it had failed.
    """
    WARMING_QUEUE.add(backend.keeper, entries)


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
    disconnects it; this router puts down only what is its own: the queue of
    rooms to fill, and, if the backend was ever built, its controllers and its
    watcher.
    """
    refuse_to_split_the_brain()
    _ = get_backend()
    yield
    WARMING_QUEUE.stop()
    if is_built():
        await get_backend().registry.shutdown()
        await get_backend().watcher.wait_until_settled()


router = APIRouter(prefix="/wsfs", lifespan=lifespan)


@asynccontextmanager
async def hold_controller(
    backend: Backend, workspace_id: UUID
) -> AsyncGenerator[WorkspaceController]:
    """The workspace's controller, held for the whole submission."""
    async with backend.registry.visit(workspace_id) as controller:
        yield controller


async def clone(
    *, source: UUID, target: UUID, user: UUID, warm: bool = True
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

    `warm` fills each copied file's collaboration room before returning,
    which is what makes the first open of a cloned file instant. Turn it
    off for a clone nobody is about to open, or to answer sooner and warm
    the rooms yourself.
    """
    backend = get_backend()
    async with hold_controller(backend, target) as controller:
        clone_result = await controller.submit(
            lambda: clone_within(backend, controller, user, source)
        )
    if warm:
        # Outside the controller: the workspace's writes are done, and
        # holding its one writer for a couple of seconds per file would
        # stall everybody else in it for the sake of an optimization.
        await warm_entries(backend, clone_result.files)
    return clone_result


async def place(
    *,
    workspace: UUID,
    files: Mapping[str, placing.Content],
    user: UUID,
    prune: bool = False,
    overwrite: bool = True,
    copied_from: UUID | None = None,
    warm: bool = True,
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
    `warm` settles each moved file's collaboration room before returning.

    Raises `place.Unusable`, before writing anything, for a call that
    cannot be satisfied at all: a path that is not a path, one path given
    twice, or one path asked to be both a file and the folder above
    another. What the WORKSPACE declines comes back in `PlacementResult.refused_paths`.
    """
    backend = get_backend()
    targets = placing.parse_files(files)  # raises before the controller is taken
    async with hold_controller(backend, workspace) as controller:
        placement = await controller.submit(
            lambda: place_within(backend, controller, user, targets, prune, overwrite, copied_from)
        )
    if warm:
        await warm_entries(backend, placement.files)
    return placement


async def revise(
    *,
    workspace: UUID,
    path: str,
    edit: Callable[[str | None], str],
    user: UUID,
    warm: bool = True,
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
    Raises `place.Unusable` for a path that is not one.
    """
    backend = get_backend()
    target = placing.segments(path)
    async with hold_controller(backend, workspace) as controller:
        placement = await controller.submit(
            lambda: revise_within(backend, controller, user, target, edit)
        )
    if warm:
        await warm_entries(backend, placement.files)
    return placement


async def revise_within(
    backend: Backend,
    controller: WorkspaceController,
    user_id: UUID,
    target: placing.Segments,
    edit: Callable[[str | None], str],
) -> tuple[PlacementResult, list[CommittedEvent]]:
    async with open_submission(backend, controller, user_id) as submission:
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
        await submission.session.commit()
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
        await submission.session.commit()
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
    backend: Backend = Depends(backend_dependency),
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

    ANSWERED BEFORE THE ROOMS ARE FILLED. Filling is three calls to the
    collaboration server per file, and a fresh workspace is nothing but
    new files -- awaited here, a 29-file problem set took ten seconds to
    answer, and five students arriving together forty. It is started
    instead and left running (see `warm_later`), and files larger than
    `WARM_AHEAD_MOST_CHARS` are left for their first open.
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
            warm=False,
        )
    except placing.Unusable as unusable:
        raise HTTPException(400, str(unusable)) from unusable
    warm_later(backend, worth_warming_ahead(placement, body.files))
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
    _: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> Response:
    """Omitting `content` asks for the entry's newest."""
    async with backend.database.session() as session:
        content_row = await resolve_content(
            backend.schema, session, workspace_id, entry_id, content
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


@router.get("/workspaces/{workspace_id}/drafts")
async def list_stranded_drafts(
    workspace_id: Annotated[UUID, APIPath()],
    _: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> StrandedDrafts:
    """Work that is still only where it was typed.

    Uncleared drafts, which is the one question a client cannot answer for
    itself: the case worth reporting is the machine that never came back,
    and its own record of what it was holding went with it.
    """
    async with backend.database.session() as session:
        return StrandedDrafts(
            drafts=await refusals.list_stranded(session, workspace_id)
        )


@router.post("/workspaces/{workspace_id}/drafts/cleared", status_code=204)
async def clear_drafts(
    workspace_id: Annotated[UUID, APIPath()],
    body: ClearedDrafts,
    user: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> None:
    """These drafts' work has since reached everybody else.

    Cleared, not deleted. The row is still what that client had, and a
    snapshot may still name it.
    """
    async with backend.database.session() as session:
        await refusals.clear(session, workspace_id, user, body.transactions)
        await session.commit()


@router.post("/workspaces/{workspace_id}/reconstruction")
async def reconstruct_entries(
    workspace_id: Annotated[UUID, APIPath()],
    body: ReconstructionRequest,
    _: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> ReconstructionResponse:
    """What a client was looking at, from the transactions it wrote down.

    A POST because the question is a list, and a long one -- a snapshot of
    a whole workspace names four tokens per entry. Nothing is mutated.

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
    # Whether its person may still be in the workspace is asked again every
    # heartbeat, and the stream ends when they may not (`follow`). Said here
    # rather than above, which the generated client carries.
    async with backend.database.session() as session:
        after, user_id = await claim_token(backend, session, workspace_id, token)
    queue: asyncio.Queue[StreamItem] = asyncio.Queue()

    async def is_allowed() -> bool:
        return await still_reaches(workspace_id, user_id)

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


# -- rooms -------------------------------------------------------------------------
#
# One entry's shared document, kept in step with its file by the only party
# with a lock to settle it. A client cannot: a document that has not synced
# looks exactly like an empty one, so two arrivals both believe the room is
# theirs to fill, and a CRDT merges two inserts rather than noticing they
# say the same thing.
#
# UNDER A WORKSPACE, for the same reason the blob routes are. `authorize`
# answers exactly one question -- may this caller reach this workspace --
# and an entry id in a path is not that question. Being let into one
# workspace does not make an entry in another one yours, so each of these
# asks separately. `updates` is the route that makes this matter: it puts
# bytes a caller supplies into a document other people are reading.


async def require_entry_in_workspace(backend: Backend, workspace_id: UUID, entry_id: UUID) -> None:
    """That this workspace is the one this entry belongs to.

    The same two lines `resolve_content` opens with, and for the same
    reason: an entry belongs to exactly one workspace, so nobody has to be
    told which -- but it does have to be checked.
    """
    async with backend.database.session() as session:
        entry = await session.get(Entry, entry_id)
    if entry is None or entry.workspace_id != workspace_id:
        raise HTTPException(404, "no such entry in this workspace")


_ENTRY_NOW = (
    select(
        col(Entry.workspace_id),
        case((col(Head.deleted), None), else_=col(Head.content_version)).label("content_version"),
    )
    .outerjoin(Head, col(Head.entry_id) == col(Entry.id))
    .where(col(Entry.id) == bindparam("entry"))
)
"""Which workspace an entry is in, and the version its file is at now."""


@router.post("/workspaces/{workspace_id}/rooms/{entry_id}")
async def ensure_room(
    workspace_id: Annotated[UUID, APIPath()],
    entry_id: Annotated[UUID, APIPath()],
    _: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> RoomStanding:
    """Make this entry's room exist and say what the file says.

    Idempotent. It goes by this host's record of where the room stands;
    whoever is about to join asks `/open`, which reads the room itself.
    Nearly free when there is nothing to do, which is the common case by a
    wide margin: the common reason to ask is that somebody just saved and
    every other client with the file open heard about it. So the file's text
    is read only when the version it is at is not where the room is known to
    stand.

    A null base is not a failure. It is what a file that is not text a
    room can hold answers -- bytes written over it, or a deletion -- and
    the caller's own read is the first moment anybody could know that.
    """
    async with backend.database.reading() as session:
        file = (await session.execute(_ENTRY_NOW, {"entry": entry_id})).one_or_none()
    if file is None or file.workspace_id != workspace_id:
        raise HTTPException(404, "no such entry in this workspace")
    if backend.keeper.is_known_to_stand_at(str(entry_id), str(file.content_version)):
        return RoomStanding(base=file.content_version)
    standing = await backend.keeper.ensure(str(entry_id))
    return RoomStanding(base=None if standing is None else UUID(standing))


@router.post("/workspaces/{workspace_id}/rooms/{entry_id}/open")
async def open_room(
    workspace_id: Annotated[UUID, APIPath()],
    entry_id: Annotated[UUID, APIPath()],
    _: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> RoomStanding:
    """`ensure_room`, for somebody about to join: the room is READ, and what
    the collaboration service lost of it is put back.

    Asked once for each file opened, never after a save. `ensure_room` goes by
    where this server remembers the room to stand, and a service that was
    restarted makes exactly that wrong, so nothing remembered may answer this
    one. See `Keeper.check`.
    """
    await require_entry_in_workspace(backend, workspace_id, entry_id)
    standing = await backend.keeper.check(str(entry_id))
    return RoomStanding(base=None if standing is None else UUID(standing))


@router.post("/workspaces/{workspace_id}/rooms/{entry_id}/whole")
async def is_room_whole(
    workspace_id: Annotated[UUID, APIPath()],
    entry_id: Annotated[UUID, APIPath()],
    _: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> RoomWholeness:
    """Whether this room has all that its file says, by reading the room.

    Asked by a browser that has the file open and sees that the two differ,
    before it stores what the room says. See `Keeper.is_whole`.
    """
    await require_entry_in_workspace(backend, workspace_id, entry_id)
    return RoomWholeness(whole=await backend.keeper.is_whole(str(entry_id)))


@router.post("/workspaces/{workspace_id}/rooms/{entry_id}/warm", status_code=202)
async def warm_room(
    workspace_id: Annotated[UUID, APIPath()],
    entry_id: Annotated[UUID, APIPath()],
    later: BackgroundTasks,
    _: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> None:
    """Fill this room now, so that opening the file later is instant.

    Creating a room, asking what it holds and filling it is three calls to
    the collaboration server and takes a second or two. Somebody opening a
    file waits for all of it, because an editor bound to a room that has
    not been filled shows an empty document and then saves that over the
    real file.

    Nobody is waiting when a file is CREATED, so that is where this
    belongs -- whether a person made it or a workspace was cloned for one.
    Answered before the work starts, because the answer is not the point.
    """
    await require_entry_in_workspace(backend, workspace_id, entry_id)
    later.add_task(_warm, backend.keeper, str(entry_id))


async def _warm(keeper: Keeper, entry: str) -> None:
    """After the answer, so there is nobody to tell of a service that is away,
    and whoever opens the file asks again. Raised, it closed the connection
    under the next request on it."""
    try:
        _ = await keeper.ensure(entry)
    except ServiceAway as away:
        _log.warning("room %s: not warmed: %s", entry, away)


@router.post("/workspaces/{workspace_id}/rooms/{entry_id}/stored", status_code=204)
async def record_stored_version(
    workspace_id: Annotated[UUID, APIPath()],
    entry_id: Annotated[UUID, APIPath()],
    body: StoredVersion,
    _: UUID = Depends(authorize_workspace_write),
    backend: Backend = Depends(backend_dependency),
) -> None:
    """A member of this room wrote the file.

    For a client that stores by some other way than a write marked `shared`,
    which says so itself. The app's own browser does not call this. One POST
    here, and everybody else's settle finds nothing to do.
    """
    await require_entry_in_workspace(backend, workspace_id, entry_id)
    await backend.keeper.note_stored(str(entry_id), str(body.version))


@router.post("/workspaces/{workspace_id}/rooms/{entry_id}/updates", status_code=204)
async def hand_over(
    workspace_id: Annotated[UUID, APIPath()],
    entry_id: Annotated[UUID, APIPath()],
    request: Request,
    _: UUID = Depends(authorize_workspace_write),
    backend: Backend = Depends(backend_dependency),
) -> Response:
    """Put a client's own document update into the room for it.

    The one thing a client cannot do for itself when it can reach this
    host and not the collaboration server. Its work is already kept as a
    draft and cannot be lost -- but nobody else would see it until that
    connection came back, which can be a long time and is not a good
    enough reason.

    FORWARDED, NOT INTERPRETED. The update carries its own identities, so
    it merges exactly once however many routes it arrives by, including
    this client's own connection when that returns. When this host cannot
    reach that server either, it is kept in this host's copy of the room, for
    whoever joins next (`Keeper.hand_over`).

    Sized like a blob, and for the same reason: this is the one route here
    whose body a caller chooses the length of.
    """
    await require_entry_in_workspace(backend, workspace_id, entry_id)
    size = declared_size(request)
    if size is None or size > backend.max_blob_bytes:
        return JSONResponse({"rejected": True, "reason": "too large"}, 413)
    try:
        await backend.keeper.hand_over(str(entry_id), await request.body())
    except RefusedUpdate as refused:
        # That server may allow less than this one. The same answer, so that the
        # client keeps its draft and doesn't ask again.
        _log.warning("room %s: %s", entry_id, refused)
        return JSONResponse({"rejected": True, "reason": "refused by the collaboration service"}, 413)
    return Response(status_code=204)
