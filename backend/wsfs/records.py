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

WHAT THEY CAN STILL BE REFUSED FOR is the claim itself. A snapshot naming a
version this server never heard of describes a state that never existed, and an
execution against a snapshot nobody took is output with no subject. Keeping
either would be keeping a sentence with no referent.

HEARD OF, NOT ONLY ISSUED. A client names what is on its screen, and that is
not always a version anybody else has: text kept as a draft because it had
reached nobody, or a write this server went on to refuse. Both are rows here,
`reconstruct` rebuilds both, and a snapshot naming one describes something
real -- the code a run executed, or the code a question was about. Refusing it
left the run linked to an older version, or the question asked with no code at
all.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from uuid import UUID

from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from .contract import Execute, SeenEntry, Snapshot, Versions
from .models import LOGS, REFUSED_LOGS, Entry, Execution, SnapshotDifference, WorkspaceSnapshot
from .tree import Node, Tree, held_paths


async def _find_issued(session: AsyncSession, versions: set[UUID]) -> set[UUID]:
    """Which of these this server actually minted, across every log.

    All five, not just the content one: a snapshot names what an entry was
    CALLED and where it lived as well as what it held, and a token from any of
    those is as real as one from any other.
    """
    if not versions:
        return set()
    matches: set[UUID] = set()
    for log in LOGS:
        rows = (
            await session.exec(select(log.id).where(col(log.id).in_(versions)))
        ).all()
        matches.update(rows)
    return matches


async def _find_kept_aside(
    session: AsyncSession, workspace_id: UUID, versions: set[UUID]
) -> set[UUID]:
    """Which of these this workspace kept without applying: a draft, or a
    request that was refused.

    Scoped by the refused row's own workspace column, as `reconstruct` reads
    them -- so another workspace's draft is still a version this one never
    heard of. Every refused log, not just content: a snapshot names an entry's
    name and place as well, and `reconstruct` rebuilds a refused rename the
    same way it rebuilds a refused write.
    """
    if not versions:
        return set()
    matches: set[UUID] = set()
    for table in REFUSED_LOGS:
        rows = (
            await session.exec(
                select(table.transaction).where(
                    col(table.workspace_id) == workspace_id,
                    col(table.transaction).in_(versions),
                )
            )
        ).all()
        matches.update(rows)
    return matches


def _list_named_versions(differences: Sequence[SnapshotDifference]) -> set[UUID]:
    return {
        version
        for one in differences
        for version in (one.name_version, one.parent_version, one.deleted_version, one.content_version)
        if version is not None
    }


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
) -> list[SnapshotDifference]:
    """Where the workspace the client describes is not the one held here now.

    Asked with the workspace locked (`stream.Positions`), so "now" is one
    position, and it is the one the snapshot is kept with."""
    held = _files_held(await tree.nodes(session, workspace_id))
    named = {entry.id: _versions(entry.id, entry) for entry in request.entries}
    otherwise = [versions for entry, versions in named.items() if versions != held.get(entry)]
    not_named = [Versions(id=entry) for entry in held if entry not in named]
    return [
        SnapshotDifference(
            snapshot_id=request.transaction, entry_id=one.id, **one.model_dump(exclude={"id"})
        )
        for one in [*otherwise, *not_named]
    ]


async def refuses_snapshot(
    session: AsyncSession, workspace_id: UUID, request: Snapshot, differences: Sequence[SnapshotDifference]
) -> str | None:
    """Only the differences are looked into: a file named as it is held here
    is, by that, in this workspace and at versions this server issued."""
    if not request.entries:
        return "a snapshot of nothing describes nothing"

    versions = _list_named_versions(differences)
    unknown = versions - await _find_issued(session, versions)
    unknown -= await _find_kept_aside(session, workspace_id, unknown)
    if unknown:
        return (
            f"{len(unknown)} of the versions named were never issued, so this "
            "describes a state the workspace was never in"
        )

    entries = {one.entry_id for one in differences}
    rows = (
        await session.exec(
            select(Entry.id).where(
                col(Entry.id).in_(entries),
                col(Entry.workspace_id) == workspace_id,
            )
        )
    ).all()
    missing = entries - set(rows)
    return (
        None
        if not missing
        else f"{len(missing)} of the entries named are not in this workspace"
    )


async def refuses_execution(
    session: AsyncSession, tree: Tree, workspace_id: UUID, request: Execute
) -> str | None:
    past = await workspace_at(session, tree, workspace_id, request.snapshot)
    if past is None:
        return "no snapshot of that name was taken in this workspace"
    if request.id not in past.files():
        return "that entry is not in that snapshot, so this ran against something else"
    return None


async def is_recorded(
    session: AsyncSession, request: Snapshot | Execute
) -> bool:
    """Whether this transaction is already here.

    Dedup, and the same rule as everywhere else: a client whose connection
    dropped re-sends what it sent, and the second copy must be answered rather
    than recorded twice. Asked of the table this request would write, which is
    enough because these ids are never spent on anything else -- neither op
    can name an entry property, so there is no other table to collide in.
    """
    if isinstance(request, Snapshot):
        existing = (
            await session.exec(
                select(WorkspaceSnapshot.id)
                .where(col(WorkspaceSnapshot.id) == request.transaction)
                .limit(1)
            )
        ).first()
        return existing is not None
    existing = (
        await session.exec(
            select(Execution.id)
            .where(col(Execution.id) == request.transaction)
            .limit(1)
        )
    ).first()
    return existing is not None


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
    """Newest first, which is the only order these are ever read in."""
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
    nodes: list[Node]
    """The whole tree as the server held it then, folders and tombstones too."""
    differences: dict[UUID, Versions]
    """The files that were otherwise on that screen, by entry."""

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
        nodes=await tree.nodes_at(session, workspace_id, taken.position),
        differences={one.entry_id: _versions(one.entry_id, one) for one in differences},
    )
