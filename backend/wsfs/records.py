"""Two things a client records that change nothing.

A SNAPSHOT is a claim that the workspace looked like this: a set of files,
each at the four tokens that are its identity. An EXECUTION is what came out
of running one of those files, against one of those snapshots.

A CLIENT SAYS ALL OF IT AND LITTLE OF IT IS KEPT. Nearly every token named is
the one the server holds, and the logs already say what it held at every
position; so what is kept is the position, and the files that were otherwise
(`models.WorkspaceSnapshot`). `workspace_at` gives back exactly what was said.

WHY THEY ARE TRANSACTIONS AT ALL, rather than a side channel. Both are made by
a client that may be offline, and both are worth exactly as much as the
guarantee that they arrive -- an execution that never reached the server is
evidence of nothing. Being transactions puts them in the outbox, which is the
one machine here that promises delivery.

WHY THEY ARE NOT LOGS. Neither changes any entry, so neither belongs in the
event stream, the delta chain, or the position counter. A subscriber replaying
a workspace must not see them, and it cannot: they are in tables of their own
rather than filtered out of the ones it reads. That is also why they present
no token and cannot lose a compare-and-swap -- there is nothing to swap.

WHAT THEY CAN STILL BE REFUSED FOR is having no subject: a snapshot that names
no file of this workspace, and an execution against a snapshot nobody took.

NOT FOR NAMING A VERSION THAT ISN'T HERE. A client names what is on its screen,
and that is not always a version anybody else has: text kept as a draft because
it had reached nobody, a write this server went on to refuse, or A SAVE THAT
HAS NOT ARRIVED YET. A page takes the snapshot of a run or a question at the
moment of it, and queues it with the save of what is on screen; the snapshot
may be answered first, or alone if the save is lost. Refused, the run or the
question was linked to an older version, which is not what its person saw. So
a snapshot is kept as it names things, and each version reads back as what it
said once it is here (`reconstruct`): the file's, one kept beside it, or one
refused. Until then it is said not to have arrived.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import select as select_columns
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from .contract import Execute, SeenEntry, Snapshot, Versions
from .models import Entry, Execution, SnapshotDifference, WorkspaceSnapshot
from .spent import Reader
from .tree import Node, Tree, held_paths


def _versions(entry: UUID, holder: Node | SeenEntry | SnapshotDifference) -> Versions:
    return Versions(
        id=entry,
        name_version=holder.name_version,
        parent_version=holder.parent_version,
        deleted_version=holder.deleted_version,
        content_version=holder.content_version,
    )


def _files_held(nodes: list[Node]) -> dict[UUID, Versions]:
    """What a client that is up to date, with nothing unsent, names: every
    file that has a path, at the versions it holds."""
    return {node.id: _versions(node.id, node) for node in held_paths(nodes).values() if not node.is_folder}


async def differences_in(
    session: AsyncSession, tree: Tree, workspace_id: UUID, request: Snapshot
) -> list[SnapshotDifference] | None:
    """Where the workspace the client describes is not the one held here now.
    None when it names no entry of this workspace at all.

    AN ENTRY THAT ISN'T HERE IS LEFT OUT, and the rest is kept: its create was
    refused, or it is another workspace's. A VERSION THAT ISN'T HERE IS KEPT AS
    IT IS NAMED. It may be a save that arrives a moment later, and nothing but
    its id can say so. Whoever reads the snapshot is told which versions this
    workspace has nothing for (`reconstruct`), and is never given another.

    Asked with the workspace locked (`stream.Positions`), so "now" is one
    position, and it is the one the snapshot is kept with."""
    held = _files_held(await tree.nodes(session, workspace_id))
    named = {entry.id: _versions(entry.id, entry) for entry in request.entries}
    otherwise = {entry: versions for entry, versions in named.items() if versions != held.get(entry)}
    here = set[UUID]()
    if otherwise:
        here |= set(
            await session.exec(
                select(Entry.id).where(col(Entry.id).in_(otherwise), col(Entry.workspace_id) == workspace_id)
            )
        )
    if not here and len(otherwise) == len(named):
        return None
    not_named = [Versions(id=entry) for entry in held if entry not in named]
    return [
        SnapshotDifference(
            snapshot_id=request.transaction, entry_id=one.id, **one.model_dump(exclude={"id"})
        )
        for one in [*(versions for entry, versions in otherwise.items() if entry in here), *not_named]
    ]


def refuses_snapshot(request: Snapshot, differences: Sequence[SnapshotDifference] | None) -> str | None:
    if not request.entries:
        return "a snapshot of nothing describes nothing"
    if differences is None:
        return "none of the entries named are in this workspace"
    return None


async def refuses_execution(
    session: AsyncSession, tree: Tree, workspace_id: UUID, request: Execute
) -> str | None:
    past = await workspace_at(session, tree, workspace_id, request.snapshot)
    if past is None:
        return "no snapshot of that name was taken in this workspace"
    if request.id not in past.files():
        return "that entry is not in that snapshot, so this ran against something else"
    return None


async def find_recorded(session: AsyncSession, request: Snapshot | Execute) -> tuple[UUID, UUID] | None:
    """Whose this transaction is, and which workspace's, if it is already here.

    Dedup, and the same rule as everywhere else: a client whose connection
    dropped re-sends what it sent, and the second copy must be answered rather
    than recorded twice. Asked of the table this request would write, which is
    enough because these ids are never spent on anything else -- neither op
    can name an entry property, so there is no other table to collide in.

    WHOSE, because the id is everybody's to send: a snapshot's is read by all
    of its workspace, and a run names it. Only the one who recorded it is
    answered that it is recorded (`service._record`).
    """
    table = WorkspaceSnapshot if isinstance(request, Snapshot) else Execution
    found = (
        await session.execute(
            select_columns(col(table.user_id), col(table.workspace_id)).where(col(table.id) == request.transaction).limit(1)
        )
    ).first()
    return None if found is None else (found[0], found[1])


def snapshot_row(
    workspace_id: UUID, user_id: UUID, request: Snapshot, position: int
) -> WorkspaceSnapshot:
    return WorkspaceSnapshot(
        id=request.transaction, workspace_id=workspace_id, user_id=user_id, position=position
    )


def execution_row(
    workspace_id: UUID, user_id: UUID, request: Execute
) -> Execution:
    return Execution(
        id=request.transaction,
        snapshot=request.snapshot,
        entry_id=request.id,
        user_id=user_id,
        workspace_id=workspace_id,
        outputs=request.outputs,
        ok=request.ok,
        utc_offset=request.offset,
    )


async def executions_of(
    session: AsyncSession, workspace_id: UUID, entry_id: UUID, limit: int
) -> list[Execution]:
    """One file's runs, newest first."""
    return list(
        (
            await session.exec(
                select(Execution)
                .where(
                    col(Execution.entry_id) == entry_id,
                    col(Execution.workspace_id) == workspace_id,
                )
                .order_by(col(Execution.timestamp).desc())
                .limit(limit)
            )
        ).all()
    )


@dataclass(frozen=True)
class PastWorkspace:
    """A workspace as a snapshot had it."""

    user_id: UUID
    """Whose screen it was: a draft it names is theirs alone."""
    position: int
    """Where the workspace stood when the snapshot got here."""
    nodes: list[Node]
    """The whole tree as the server held it then, folders and tombstones too."""
    differences: dict[UUID, Versions]
    """The files that were otherwise on that screen, by entry."""

    @property
    def reader(self) -> Reader:
        """Who reads the versions it names, and of what moment: its taker's
        own work, and what the workspace had by then (`spent.Reader`)."""
        return Reader(user=self.user_id, before=self.position)

    def files(self) -> dict[UUID, Versions]:
        """Every file the snapshot named, at the versions it named."""
        files = {**_files_held(self.nodes), **self.differences}
        return {entry: one for entry, one in files.items() if one.name_version is not None}


async def workspace_at(
    session: AsyncSession, tree: Tree, workspace_id: UUID, snapshot: UUID
) -> PastWorkspace | None:
    """What a snapshot of this workspace described, or None if none of that
    name was taken here."""
    taken = await session.get(WorkspaceSnapshot, snapshot)
    if taken is None or taken.workspace_id != workspace_id:
        return None
    differences = await session.exec(
        select(SnapshotDifference).where(col(SnapshotDifference.snapshot_id) == snapshot)
    )
    return PastWorkspace(
        user_id=taken.user_id,
        position=taken.position,
        nodes=await tree.nodes_at(session, workspace_id, taken.position),
        differences={one.entry_id: _versions(one.entry_id, one) for one in differences},
    )
