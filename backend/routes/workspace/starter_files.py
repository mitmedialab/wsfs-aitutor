"""Giving a workspace its activity's starter files: by the server, once each.

WHAT THEY ARE. Files in the activity's own files (`/activity`) that its
settings name (`starter_files` in `/activity/settings.json`, projected to
`WorkspaceConfig.starter_files`): a file, or a folder and everything in it.
Each lands in a student's work at the same path it has in `/activity`, text
or bytes alike, with the pictures and figures its text names.

WHAT IS SHOWN ABOVE ONE. An entry may name a markdown file in `/activity`
as its `metadata`. The page shows that file's text above the starter file
(above each file of a folder), by the starter file's path in the student's
work, as `/workspace/default` read it (`find_metadata_files`); and the tutor is told
its path when the starter file is on screen (`metadata_in_work`).

THE RULE. Each time a workspace's OWNER opens it (`/workspace/default`), the
server places every starter file this workspace has never been given, and
records that it gave it (`GivenStarterFile`), by the file's ENTRY in
`/activity`. Nothing else places starter files. So:

- a new workspace gets every starter file, folders and all;
- a file staff add to `/activity`, or name in the settings, later reaches
  existing workspaces on their owner's next open;
- a starter file the student deleted, renamed or moved is not given again,
  and neither is one staff renamed in `/activity` (it is the same entry);
- a student's own file at a starter file's path is never overwritten: the
  file is refused there, and recorded as given all the same;
- somebody visiting a shared workspace places nothing;
- editing a starter file in `/activity` changes no workspace already given
  it. One deleted there and made again is a new entry, and is given to
  every workspace again (where the path is free).

PLACED, THEN RECORDED. Placing is additive and repeatable (`wsfs.main.place`
with `overwrite=False`): a path already holding exactly that content is left
alone, and one holding anything else is refused. So two tabs opening at once
both place, the second changes nothing, and both record with `ON CONFLICT DO
NOTHING`. An open that fails between the two records nothing, and the next
one tries again.
"""

import logging
from collections.abc import Mapping, Sequence
from uuid import UUID

from sqlalchemy.dialects.postgresql import insert
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.models.course_activity import CourseActivity, StarterFileSetting
from database.models.file_system import GivenStarterFile
from database.models.workspace import Workspace
from database.sqlmodel_utils.associations import get_id
from routes import filesystems
from wsfs import place as placing
from wsfs.backend import get_backend
from wsfs.clone import content_of
from wsfs.contract import Kind, TextBody
from wsfs.main import place, warm_later, worth_warming_ahead
from wsfs.tree import Node

logger = logging.getLogger(__name__)


def in_activity(path: str) -> placing.Segments | None:
    """A path the settings name (`/activity/main.py`, `/activity/data/`) as
    a path in the activity's files; None for one that isn't one."""
    if not path.startswith("/activity/"):
        return None
    try:
        return placing.segments(path[len("/activity/") :].rstrip("/"))
    except placing.Unusable:
        return None


def select_named_files(
    entries: Sequence[StarterFileSetting], held_nodes: Mapping[placing.Segments, Node]
) -> dict[placing.Segments, Node]:
    """The files the settings' entries name in `/activity` (`held_nodes`), by
    their path there: a file named, and every file under a folder named. An
    entry that names nothing there yet names nothing."""
    files: dict[placing.Segments, Node] = {}
    for entry in entries:
        at = in_activity(entry.path)
        node = None if at is None else held_nodes.get(at)
        if at is None or node is None:
            continue
        if not node.is_folder:
            files[at] = node
            continue
        for path, under in held_nodes.items():
            if path[: len(at)] == at and len(path) > len(at) and not under.is_folder:
                files[path] = under
    return files


def find_metadata_files(
    entries: Sequence[StarterFileSetting], held_nodes: Mapping[placing.Segments, Node]
) -> dict[placing.Segments, tuple[placing.Segments, Node]]:
    """Each starter file whose entry names a `metadata` file that is there,
    by its path in `/activity`, with that file's path and node there. A
    folder's metadata goes with each file in it, but not with the metadata
    file itself, were it one of them. The first entry that gives a file
    metadata is the one it has."""
    metadata_by_path: dict[placing.Segments, tuple[placing.Segments, Node]] = {}
    for entry in entries:
        at = None if entry.metadata is None else in_activity(entry.metadata)
        node = None if at is None else held_nodes.get(at)
        if at is None or node is None or node.is_folder:
            continue
        for path in select_named_files([entry], held_nodes):
            if path != at:
                metadata_by_path.setdefault(path, (at, node))
    return metadata_by_path


ActivityFiles = tuple[Sequence[StarterFileSetting], Mapping[placing.Segments, Node]]
"""The starter files an activity's settings name, and every path in its files."""


async def read_activity_files(db_session: AsyncSession, activity_id: UUID) -> ActivityFiles:
    """The activity's starter files as its settings name them, and every
    path in its files; nothing when it names none."""
    config = await CourseActivity.Get_Config(db_session, activity_id)
    if config is None or not config.starter_files:
        return [], {}
    activity_files = await filesystems.find(db_session, "activity", activity_id=activity_id)
    if activity_files is None:
        return [], {}
    nodes = await get_backend().schema.tree.nodes(db_session, activity_files)
    return config.starter_files, placing.held_paths(nodes)


async def metadata_in_work(db_session: AsyncSession, workspace_id: UUID) -> dict[str, str]:
    """For a person's work, each starter file's path there that has
    metadata (`main.py`), with the metadata file's path as the tutor reads
    it (`/activity/INSTRUCTIONS.md`). Empty for any other workspace."""
    workspace = await db_session.get(Workspace, workspace_id)
    if workspace is None or workspace.kind != "work" or workspace.activity_id is None:
        return {}
    entries, held_nodes = await read_activity_files(db_session, workspace.activity_id)
    return {
        placing.join_path(path): f"/activity/{placing.join_path(at)}"
        for path, (at, _) in find_metadata_files(entries, held_nodes).items()
    }


async def read_text(db_session: AsyncSession, node: Node) -> str | None:
    """What one of an activity's files says; None for a folder or bytes.

    `placing.text_of`, from memory after the first student: a class is given
    the same files within a minute. Sound because nothing here is inside a
    write to them."""
    content = node.content
    if content is None or content.kind is not Kind.TEXT:
        return None
    return await get_backend().schema.text.read_committed(db_session, node.id, content.position)


async def give(
    db_session: AsyncSession,
    *,
    workspace_id: UUID,
    activity: ActivityFiles,
    owner_id: UUID,
) -> None:
    """Place every starter file this workspace was never given, and record it.

    `activity` is what `read_activity_files` answered for its activity.
    Reads which were given, and nothing else, when there is nothing new to
    give. Placed on behalf of `owner_id`, who must own the
    workspace; nothing here checks that. Rooms are filled afterwards,
    unawaited (`warm_later`).
    """
    files = select_named_files(*activity)
    if not files:
        return
    given_ids = set(
        (
            await db_session.exec(
                select(GivenStarterFile.source_entry_id)
                .where(col(GivenStarterFile.workspace_id) == workspace_id)
                .where(col(GivenStarterFile.source_entry_id).in_([node.id for node in files.values()]))
            )
        ).all()
    )
    ungiven_files = {path: node for path, node in files.items() if node.id not in given_ids}
    if not ungiven_files:
        return

    # Every one is a file in the activity's own files.
    [activity_files] = {node.entry.workspace_id for node in ungiven_files.values()}
    schema = get_backend().schema
    contents: dict[str, placing.Content] = {}
    for path, node in ungiven_files.items():
        body = await read_text(db_session, node)
        if body is None:
            body = await content_of(schema, db_session, node)
        contents[placing.join_path(path)] = body.content if isinstance(body, TextBody) else body  # type: ignore[assignment]
    # Ends this session's read, so the request does not hold its connection
    # while the placement runs on a connection of its own.
    await db_session.commit()

    for placement, files_sent in await _place_all(workspace_id, owner_id, activity_files, contents):
        if placement.refused_paths:
            logger.info(
                "workspace %s refused starter files: %s",
                workspace_id,
                ", ".join(f"{refusal.path} ({refusal.reason})" for refusal in placement.refused_paths),
            )
        warm_later(get_backend(), worth_warming_ahead(placement, files_sent))

    await db_session.exec(
        insert(GivenStarterFile)
        .values(
            [
                {"id": get_id(), "workspace_id": workspace_id, "source_entry_id": node.id}
                for node in ungiven_files.values()
            ]
        )
        .on_conflict_do_nothing(index_elements=["workspace_id", "source_entry_id"])
    )
    await db_session.commit()


async def _place_all(
    workspace_id: UUID, owner_id: UUID, activity_files: UUID, files: Mapping[str, placing.Content]
) -> Sequence[tuple[placing.PlacementResult, Mapping[str, placing.Content]]]:
    """Every file placed in one transaction, each with the files it was sent.

    One at a time when the set cannot be placed at once: two paths that are
    one path spelled two ways, or a file at a path another file needs as a
    folder. Each path is fine alone, so each lands or is refused on its own.
    """
    try:
        return [(await _additively(workspace_id, owner_id, activity_files, files), files)]
    except placing.Unusable:
        return [
            (await _additively(workspace_id, owner_id, activity_files, {path: content}), {path: content})
            for path, content in files.items()
        ]


async def _additively(
    workspace_id: UUID, owner_id: UUID, activity_files: UUID, files: Mapping[str, placing.Content]
) -> placing.PlacementResult:
    return await place(
        workspace=workspace_id,
        files=files,
        user=owner_id,
        prune=False,
        overwrite=False,
        copied_from=activity_files,
        warm=False,
    )
