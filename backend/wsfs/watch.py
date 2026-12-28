"""Files the app acts on once a write to them has committed.

A WATCH is one file the app names: a name at the root of every workspace of
one kind (an activity's `settings.json`, say), and what to do with what it
says. What it does is usually make it true in a table, so that nothing has to
read the file on every request: the file is where the thing is set, and the
table is a copy this keeps.

HOW A WRITE REACHES IT. `WorkspaceController.submit` hands each commit's
events to `Watcher.note_commit`, inside the write lock, which notes the
workspace and returns at once. A task per workspace, outside the lock, waits
`settle_seconds` for the writes to settle (an editor saves every second or so
while somebody types), then reads each watched file, and, when its version is
not the one it last looked at, hands its text to the watch. One check runs at
a time per workspace; a write that lands during one runs another after it.

WHAT A WATCH ANSWERS is a list of problems, never an exception: each says
where in the file (a JSON pointer, "" for the whole of it) and what is wrong.
None that `blocks` means the version took effect, with any others kept as
notes. One that blocks means none of it did: whatever the watch changed is rolled back, and the version before stays
in effect. All or nothing, so a table never holds half of one version and
half of another. Either way the outcome is kept in `WatchedFile`, one row per
file, which is what an editor reads to say which version is in effect and
what is wrong with the one it holds (`GET /wsfs/workspaces/{id}/watched`).

PUSHED, NOT ASKED FOR. Each time a check changes where a file stands, the
watcher tells every stream open on its workspace (`tell`, which is
`ControllerRegistry.tell`): a `watched_state` event beside the stream's file events
(`main.follow`), with the file's state but not its schema, only the schema's
hash, so a page holding an older schema knows to ask for it again. A stream
that opens later is told where each file stands as it starts, so a page that
connects after a change, or reconnects, still has it. An editor asks the
route once, for the schemas, and is told the rest.

AT START, `Watcher.reconcile` checks every workspace of each watched kind, so
a write that committed while nothing was watching (a crash between the commit
and the check) is caught up. A check of a file that has not moved on since
its row is two reads.

PINNED. A watched file cannot be deleted, renamed or moved
(`Refusal.PINNED`): its name at the root is how it is found. `list_pinned` answers
those names for a workspace, and every submission carries them.

The watches themselves are the host's (`routes/watched.py`): which files, of
which kinds of workspace, and what each one's text is made into.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Collection, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Protocol, final
from uuid import UUID

from pydantic import BaseModel, Field
from sqlalchemy.exc import IntegrityError
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.root import Database
from database.sqlmodel_utils.associations import now

from .contract import Kind
from .controller import Notice
from .models import Origin, TextContent, WatchedFile
from .service import Workspaces
from .stream import CommittedEvent
from .tree import Node

_log = logging.getLogger(__name__)


class Problem(BaseModel):
    """One thing wrong with a version of a watched file."""

    where: str
    """A JSON pointer into the file (`/slug`, `/starter_files/2`), or "" for
    the whole of it: text that is not JSON, say."""
    what: str
    """Said to the person editing the file, in their words."""
    blocks: bool = True
    """Whether it keeps the version from taking effect. A note that doesn't
    (an instruction file that isn't there yet, skipped until it is) is kept
    and shown all the same."""


Apply = Callable[[AsyncSession, UUID, str | None], Awaitable[list[Problem]]]
"""Make what a watched file says true.

Given a session, the workspace, and the file's text (None when it has no such
file, or the file holds bytes), either change what the file governs, in that
session, and answer no problem that `blocks`; or answer what is wrong. On any
problem that blocks, the watcher rolls back whatever this changed. It does
not commit."""


@final
@dataclass(frozen=True)
class Watch:
    """One file the app acts on."""

    kind: str
    """Which workspaces have it: those `Kinds.kind_of` calls this."""
    name: str
    """The file: this name at their root."""
    title: str
    """What the people editing it call it ("Activity settings"), shown in
    place of its bare name."""
    apply: Apply
    schema: dict[str, Any] | Callable[[], dict[str, Any]] | None = None
    """The JSON Schema its text follows, if it is JSON an editor can draw as a
    form, or what makes it when it is served (for choices only known then).
    Served with its status, so the editor needs nothing else."""

    def schema_now(self) -> dict[str, Any] | None:
        return self.schema() if callable(self.schema) else self.schema


class Kinds(Protocol):
    """What the watcher asks the host about its workspaces."""

    async def kind_of(self, session: AsyncSession, workspace_id: UUID) -> str | None:
        """The workspace's kind; None for no such workspace."""
        ...

    async def of_kind(self, session: AsyncSession, kind: str) -> list[UUID]:
        """Every workspace of this kind."""
        ...


class People(Protocol):
    """How the host shows a person, to say who saved a version."""

    async def describe_people(self, session: AsyncSession, users: Collection[UUID]) -> dict[UUID, str]:
        """Each of these people as the host shows them; one it can't say is
        left out."""
        ...

    async def tells(self, session: AsyncSession, workspace_id: UUID, viewer: UUID) -> bool:
        """Whether `viewer`, who may read this workspace, is told who people
        are in it: a file's history names nobody to somebody it is not."""
        ...


Tell = Callable[[UUID, Notice], None]
"""Put a notice on every stream open on a workspace (`ControllerRegistry.tell`).
It must not block: it is called inside a check."""

WATCHED_STATE = "watched_state"
"""The stream's event that says where a watched file stands."""


def _origin(stored: str | None) -> Origin | None:
    return None if stored is None else Origin(stored)


class SavedVersion(BaseModel):
    """One version of a watched file, as the file's history has it."""

    version: UUID
    """The file's content version."""
    saved_at: datetime | None
    """When the server took it. None only for a version the history no
    longer has."""
    saved_by: str | None
    """Who saved it, as the host shows a person (`People`); None when it
    can't say, and for a version nobody wrote (`origin` is `merge`)."""
    origin: Origin | None = None
    """Where it came from (`models.Origin`). None for a version the history
    no longer has, or one made before versions said."""


class WatchedState(BaseModel):
    """A watched file of one workspace, as an editor is told it: by the route,
    with its schema, and by the stream (`WATCHED_STATE`), without."""

    name: str
    title: str
    """What the people editing it call it (`Watch.title`)."""
    current: UUID | None
    """The file's content version now. When it is not `checked_version`, a check
    is on its way."""
    checked_at: datetime | None
    """When the server last looked at it; None for never. Of two states of
    one file, the one checked later is the newer."""
    checked_version: SavedVersion | None
    """The version the server last looked at, which `problems` are about.
    None when it found no such file, or one holding bytes."""
    problems: list[Problem]
    """What is wrong with `checked_version`. None that blocks means it took effect,
    and these are notes."""
    in_effect: SavedVersion | None
    """The version whose values hold; None when none has taken effect."""
    in_effect_since: datetime | None
    """When `in_effect` took effect."""
    schema_hash: str | None
    """A digest of the watch's JSON Schema as it is now: a page holding a
    schema with another hash asks the route for the new one."""
    schema_: dict[str, Any] | None = Field(default=None, alias="schema")
    """The watch's JSON Schema: from the route, never in a stream's event."""

    model_config = {"populate_by_name": True}

    def notice(self) -> Notice:
        """This state as a stream tells it: without the schema."""
        return Notice(
            event=WATCHED_STATE, payload=self.model_dump(mode="json", by_alias=True, exclude={"schema_"})
        )


def schema_hash(schema: dict[str, Any] | None) -> str | None:
    """A digest of a JSON Schema: the same for the same schema, whatever the
    order of its keys."""
    if schema is None:
        return None
    canonical = json.dumps(schema, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(canonical.encode()).hexdigest()[:16]


class _BlockingProblems(Exception):
    """A watch answered problems: unwinds its savepoint."""

    def __init__(self, problems: list[Problem]) -> None:
        super().__init__(problems)
        self.problems = problems


_UNKNOWN = object()

_KINDS_REMEMBERED = 10_000
"""How many workspaces' kinds are kept. A kind never changes, so a forgotten
one costs one read when its workspace is next written."""


@final
@dataclass
class Watcher:
    """Checks the watched files of whichever workspaces were written."""

    database: Database
    schema: Workspaces
    kinds: Kinds | None = None
    watches: Sequence[Watch] = ()
    settle_seconds: float = 0.5
    people: People | None = None
    """Who saved a version, as the host shows them; without it, nobody is
    named."""
    tell: Tell | None = None
    """Where a check's outcome goes: the workspace's open streams."""

    _kind_of: OrderedDict[UUID, str | None] = field(default_factory=OrderedDict)
    _dirty: set[UUID] = field(default_factory=set)
    _running_tasks: dict[UUID, asyncio.Task[None]] = field(default_factory=dict)
    _checking_now: dict[UUID, tuple[asyncio.Lock, list[int]]] = field(default_factory=dict)
    """One check at a time per workspace, whoever asks: the task a commit
    sets off, `reconcile`, or a route that writes a file and checks it at
    once (`routes/settings_files.edit`). Each lock with how many hold it or
    wait for it, so the last to leave removes it and this holds only the
    workspaces being checked now."""

    # -- what the host and the routes ask ----------------------------------

    def of(self, kind: str | None) -> list[Watch]:
        """The watches workspaces of this kind have."""
        return [watch for watch in self.watches if watch.kind == kind]

    async def list_pinned(self, session: AsyncSession, workspace_id: UUID) -> frozenset[str]:
        """The names at this workspace's root that may not be deleted, renamed
        or moved."""
        if not self.watches:
            return frozenset()
        return frozenset(watch.name for watch in self.of(await self._kind(session, workspace_id)))

    async def states(self, session: AsyncSession, workspace_id: UUID) -> list[WatchedState]:
        """Where each of this workspace's watched files stands, with its
        schema."""
        return [
            await self._state(session, workspace_id, watch, with_schema=True)
            for watch in self.of(await self._kind(session, workspace_id))
        ]

    async def notices(self, session: AsyncSession, workspace_id: UUID) -> list[Notice]:
        """Where each of this workspace's watched files stands, as a stream
        tells it when it opens. Empty for a workspace with none."""
        return [
            (await self._state(session, workspace_id, watch, with_schema=False)).notice()
            for watch in self.of(await self._kind(session, workspace_id))
        ]

    async def _state(
        self, session: AsyncSession, workspace_id: UUID, watch: Watch, *, with_schema: bool
    ) -> WatchedState:
        node = await self.schema.tree.at_root(session, workspace_id, watch.name)
        row = await self._row(session, workspace_id, watch.name)
        schema = watch.schema_now()
        versions = [] if row is None else [v for v in (row.checked_version, row.in_effect) if v is not None]
        saved_versions = await self._find_saved_versions(session, versions)
        return WatchedState(
            name=watch.name,
            title=watch.title,
            current=_version(node),
            checked_at=None if row is None else row.checked_at,
            checked_version=None if row is None or row.checked_version is None else saved_versions[row.checked_version],
            problems=[] if row is None else [Problem(**p) for p in row.problems],
            in_effect=None if row is None or row.in_effect is None else saved_versions[row.in_effect],
            in_effect_since=None if row is None else row.in_effect_since,
            schema_hash=schema_hash(schema),
            schema=schema if with_schema else None,
        )

    async def _find_saved_versions(self, session: AsyncSession, versions: Collection[UUID]) -> dict[UUID, SavedVersion]:
        """When each of these versions was saved, and by whom, from the
        file's history."""
        if not versions:
            return {}
        rows = (
            await session.exec(
                select(TextContent.id, TextContent.timestamp, TextContent.user_id, TextContent.origin).where(
                    col(TextContent.id).in_(list(versions))
                )
            )
        ).all()
        names_by_user = {} if self.people is None else await self.people.describe_people(
            session, {user for _, _, user, _ in rows if user is not None}
        )
        found_versions = {
            version: SavedVersion(
                version=version, saved_at=at, saved_by=None if user is None else names_by_user.get(user), origin=_origin(origin)
            )
            for version, at, user, origin in rows
        }
        return {
            version: found_versions.get(version, SavedVersion(version=version, saved_at=None, saved_by=None))
            for version in versions
        }

    # -- what a commit sets off ---------------------------------------------

    def note_commit(self, workspace_id: UUID, events: list[CommittedEvent]) -> None:
        """A write to this workspace committed. Called inside its write lock,
        so this only notes it: the check runs after, in a task of its own."""
        if not self.watches or not events:
            return
        known_kind = self._kind_of.get(workspace_id, _UNKNOWN)
        if known_kind is not _UNKNOWN and not self.of(known_kind):  # type: ignore[arg-type]
            return
        self._dirty.add(workspace_id)
        loop = asyncio.get_running_loop()
        task = self._running_tasks.get(workspace_id)
        # One loop in a server; a task of another (a test's, ended) will
        # never run again, and stands for nothing.
        if task is None or task.done() or task.get_loop() is not loop:
            self._running_tasks[workspace_id] = loop.create_task(self._check_until_clean(workspace_id))

    async def _check_until_clean(self, workspace_id: UUID) -> None:
        try:
            while workspace_id in self._dirty:
                await asyncio.sleep(self.settle_seconds)
                self._dirty.discard(workspace_id)
                try:
                    await self.check(workspace_id)
                except Exception:
                    _log.exception("checking the watched files of %s", workspace_id)
        finally:
            # No await between the last look at `_dirty` and this, so a commit
            # can't land in between and find a task that is about to end.
            try:
                this = asyncio.current_task()
            except RuntimeError:  # closed with its loop, which a server's never is
                this = None
            if this is not None and self._running_tasks.get(workspace_id) is this:
                del self._running_tasks[workspace_id]

    async def wait_until_settled(self) -> None:
        """Wait until no check is running or due: for tests, and shutdown."""
        loop = asyncio.get_running_loop()
        while True:
            for workspace_id, task in list(self._running_tasks.items()):
                if task.get_loop() is not loop and task.get_loop().is_closed():
                    del self._running_tasks[workspace_id]
            pending_tasks = [task for task in self._running_tasks.values() if task.get_loop() is loop and not task.done()]
            if not pending_tasks:
                return
            await asyncio.gather(*pending_tasks, return_exceptions=True)

    async def reconcile(self) -> None:
        """Check every workspace of each watched kind. At start."""
        async with self.database.session() as session:
            ids = [
                workspace_id
                for kind in dict.fromkeys(watch.kind for watch in self.watches)
                for workspace_id in await self._of_kind(session, kind)
            ]
        for workspace_id in ids:
            try:
                await self.check(workspace_id)
            except Exception:
                _log.exception("reconciling the watched files of %s", workspace_id)

    # -- the check -----------------------------------------------------------

    async def check(self, workspace_id: UUID) -> None:
        """Look at each of this workspace's watched files, and apply the ones
        whose version is not the one last looked at."""
        lock, users = self._checking_now.setdefault(workspace_id, (asyncio.Lock(), [0]))
        users[0] += 1
        try:
            async with lock:
                async with self.database.session() as session:
                    for watch in self.of(await self._kind(session, workspace_id)):
                        await self._check(session, workspace_id, watch)
        finally:
            users[0] -= 1
            if users[0] == 0:
                del self._checking_now[workspace_id]

    async def _check(self, session: AsyncSession, workspace_id: UUID, watch: Watch) -> None:
        node = await self.schema.tree.at_root(session, workspace_id, watch.name)
        version = _version(node)
        row = await self._row(session, workspace_id, watch.name)
        if row is not None and row.checked_version == version:
            return
        text = None
        if node is not None and version is not None:
            assert node.content is not None
            text = await self.schema.text.at(session, node.id, node.content.position)

        try:
            async with session.begin_nested():
                problems = await watch.apply(session, workspace_id, text)
                if any(problem.blocks for problem in problems):
                    raise _BlockingProblems(problems)
        except _BlockingProblems as blocking_problems:
            problems = blocking_problems.problems
        except IntegrityError:
            # Two versions racing for something only one may have (a slug,
            # say): the check before the write passed for both.
            problems = [Problem(where="", what="Something else took one of these values first. Try again.")]

        if row is None:
            row = WatchedFile(workspace_id=workspace_id, name=watch.name)
            session.add(row)
        row.checked_version = version
        row.problems = [problem.model_dump() for problem in problems]
        row.checked_at = now()
        if not any(problem.blocks for problem in problems):
            row.in_effect = version
            row.in_effect_since = row.checked_at
        await session.commit()
        if self.tell is not None:
            # Inside the workspace's check, so its streams hear its checks in
            # the order they were made. The outcome stands whatever this does.
            try:
                state = await self._state(session, workspace_id, watch, with_schema=False)
                self.tell(workspace_id, state.notice())
            except Exception:
                _log.exception("telling where %s of %s stands", watch.name, workspace_id)

    # -- reading -------------------------------------------------------------

    async def _row(self, session: AsyncSession, workspace_id: UUID, name: str) -> WatchedFile | None:
        return (
            await session.exec(
                select(WatchedFile)
                .where(col(WatchedFile.workspace_id) == workspace_id)
                .where(col(WatchedFile.name) == name)
            )
        ).first()

    async def _kind(self, session: AsyncSession, workspace_id: UUID) -> str | None:
        if workspace_id in self._kind_of:
            self._kind_of.move_to_end(workspace_id)
            return self._kind_of[workspace_id]
        kind = None if self.kinds is None else await self.kinds.kind_of(session, workspace_id)
        self._kind_of[workspace_id] = kind
        while len(self._kind_of) > _KINDS_REMEMBERED:
            _ = self._kind_of.popitem(last=False)
        return kind

    async def _of_kind(self, session: AsyncSession, kind: str) -> list[UUID]:
        return [] if self.kinds is None else await self.kinds.of_kind(session, kind)


def _version(node: Node | None) -> UUID | None:
    """The text version a watched file holds; None for no file, a folder, or
    bytes."""
    if node is None or node.is_folder or node.content is None:
        return None
    return node.content.version if node.content.kind is Kind.TEXT else None
