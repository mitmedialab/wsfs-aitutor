"""Giving a workspace its activity's starter files: by the server, once each.

WHAT THEY ARE. Files in the activity's own files (`/activity`) that its
settings name (`starter_files` in `/activity/settings.json`, projected to
`WorkspaceConfig.starter_files`): a file, or a folder and everything in it.
Each lands in a student's work at the same path it has in `/activity`, text
or bytes alike.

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

from database.models.course_activity import CourseActivity
from database.models.file_system import GivenStarterFile
from database.sqlmodel_utils.associations import get_id
from routes import filesystems
from wsfs import place as placing
from wsfs.backend import get_backend
from wsfs.clone import content_of
from wsfs.contract import TextBody
from wsfs.main import place, warm_later, worth_warming_ahead
from wsfs.tree import Node

logger = logging.getLogger(__name__)


def chosen(
    entries: Sequence[str], held: Mapping[placing.Segments, Node]
) -> dict[placing.Segments, Node]:
    """The files the settings' entries name in `/activity` (`held`), by
    their path there: a file named, and every file under a folder named. An
    entry that names nothing there yet names nothing."""
    files: dict[placing.Segments, Node] = {}
    for entry in entries:
        if not entry.startswith("/activity/"):
            continue
        try:
            at = placing.segments(entry[len("/activity/") :].rstrip("/"))
        except placing.Unusable:
            continue
        node = held.get(at)
        if node is None:
            continue
        if not node.is_folder:
            files[at] = node
            continue
        for path, under in held.items():
            if path[: len(at)] == at and len(path) > len(at) and not under.is_folder:
                files[path] = under
    return files


async def give(
    db_session: AsyncSession,
    *,
    workspace_id: UUID,
    activity_id: UUID,
    owner_id: UUID,
) -> None:
    """Place every starter file this workspace was never given, and record it.

    Reads the settings and `/activity`'s tree, and nothing else, when there is
    nothing new to give. Placed on behalf of `owner_id`, who must own the
    workspace; nothing here checks that. Rooms are filled afterwards,
    unawaited (`warm_later`).
    """
    config = await CourseActivity.Get_Config(db_session, activity_id)
    if config is None or not config.starter_files:
        return
    activity_files = await filesystems.find(db_session, "activity", activity_id=activity_id)
    if activity_files is None:
        return
    schema = get_backend().schema
    held = placing.held_paths(await schema.tree.nodes(db_session, activity_files))
    files = chosen(config.starter_files, held)
    if not files:
        return
    given = set(
        (
            await db_session.exec(
                select(GivenStarterFile.source_entry_id)
                .where(col(GivenStarterFile.workspace_id) == workspace_id)
                .where(col(GivenStarterFile.source_entry_id).in_([node.id for node in files.values()]))
            )
        ).all()
    )
    ungiven = {path: node for path, node in files.items() if node.id not in given}
    if not ungiven:
        return

    contents: dict[str, placing.Content] = {}
    for path, node in ungiven.items():
        body = await content_of(schema, db_session, node)
        contents[placing.joined(path)] = body.content if isinstance(body, TextBody) else body  # type: ignore[assignment]
    # Ends this session's read, so the request does not hold its connection
    # while the placement runs on a connection of its own.
    await db_session.commit()

    for placement, files_sent in await _placed(workspace_id, owner_id, contents):
        if placement.refused:
            logger.info(
                "workspace %s refused starter files: %s",
                workspace_id,
                ", ".join(f"{refusal.path} ({refusal.reason})" for refusal in placement.refused),
            )
        warm_later(get_backend(), worth_warming_ahead(placement, files_sent))

    await db_session.exec(
        insert(GivenStarterFile)
        .values(
            [
                {"id": get_id(), "workspace_id": workspace_id, "source_entry_id": node.id}
                for node in ungiven.values()
            ]
        )
        .on_conflict_do_nothing(index_elements=["workspace_id", "source_entry_id"])
    )
    await db_session.commit()


async def _placed(
    workspace_id: UUID, owner_id: UUID, files: Mapping[str, placing.Content]
) -> Sequence[tuple[placing.Placed, Mapping[str, placing.Content]]]:
    """Every file placed in one transaction, each with the files it was sent.

    One at a time when the set cannot be placed at once: two paths that are
    one path spelled two ways, or a file at a path another file needs as a
    folder. Each path is fine alone, so each lands or is refused on its own.
    """
    try:
        return [(await _additively(workspace_id, owner_id, files), files)]
    except placing.Unusable:
        return [
            (await _additively(workspace_id, owner_id, {path: content}), {path: content})
            for path, content in files.items()
        ]


async def _additively(
    workspace_id: UUID, owner_id: UUID, files: Mapping[str, placing.Content]
) -> placing.Placed:
    return await place(
        workspace=workspace_id,
        files=files,
        user=owner_id,
        prune=False,
        overwrite=False,
        warm=False,
    )
