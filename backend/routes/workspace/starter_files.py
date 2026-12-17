"""Giving a workspace its activity's starter files: by the server, once each.

THE RULE. Each time a workspace's OWNER opens it (`/workspace/default`), the
server places every starter file of the activity that this workspace has
never been given, and records that it gave it (`StarterFilePlacement`).
Nothing else places starter files. So:

- a new workspace gets every starter file, folders and all;
- a starter file an admin adds later reaches existing workspaces on their
  owner's next open;
- a starter file the student deleted, renamed or moved is not given again;
- a student's own file at a starter file's path is never overwritten: the
  file is refused there, and recorded as given all the same;
- somebody visiting a shared workspace places nothing;
- editing a starter file's text changes no workspace already given it. A
  starter file deleted and added again is a new starter file, and is given
  to every workspace again (where the path is free).

PLACED, THEN RECORDED. Placing is additive and repeatable (`wsfs.main.place`
with `overwrite=False`): a path already holding exactly that text is left
alone, and one holding anything else is refused. So two tabs opening at once
both place, the second changes nothing, and both record with `ON CONFLICT DO
NOTHING`. An open that fails between the two records nothing, and the next
one tries again.
"""

import logging
from collections.abc import Mapping, Sequence
from uuid import UUID

from sqlalchemy import exists
from sqlalchemy.dialects.postgresql import insert
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.models.file_system import StarterFile, StarterFilePlacement
from database.sqlmodel_utils.associations import get_id
from wsfs import place as placing
from wsfs.backend import get_backend
from wsfs.main import place, warm_later, worth_warming_ahead

logger = logging.getLogger(__name__)


async def give(
    db_session: AsyncSession,
    *,
    workspace_id: UUID,
    course_event_id: UUID,
    owner_id: UUID,
) -> None:
    """Place every starter file this workspace was never given, and record it.

    One query, and nothing else, when there is nothing new to give: which is
    every open but a workspace's first and the first after an admin adds a
    file. Placed on behalf of `owner_id`, who must own the workspace; nothing
    here checks that. Rooms are filled afterwards, unawaited (`warm_later`).

    A path no workspace could hold (`wsfs.place.Unusable`) is left out and
    logged, and offered again next time: an admin can only fix it by giving
    the file a new path, which makes it a new starter file anyway.
    """
    ungiven = (
        await db_session.exec(
            select(StarterFile.id, StarterFile.path, StarterFile.content)
            .where(col(StarterFile.course_event_id) == course_event_id)
            .where(
                ~exists().where(
                    col(StarterFilePlacement.starter_file_id) == col(StarterFile.id),
                    col(StarterFilePlacement.workspace_id) == workspace_id,
                )
            )
        )
    ).all()
    if not ungiven:
        return

    files: dict[str, str] = {}
    starter_ids: list[UUID] = []
    for starter_file_id, path, content in ungiven:
        try:
            placing.segments(path)
        except placing.Unusable as unusable:
            logger.warning("starter file %s not placed: %s", starter_file_id, unusable)
            continue
        files[path] = content
        starter_ids.append(starter_file_id)
    if not starter_ids:
        return
    # Ends this session's read, so the request does not hold its connection
    # while the placement runs on a connection of its own.
    await db_session.commit()

    for placement, files_sent in await _placed(workspace_id, owner_id, files):
        if placement.refused:
            logger.info(
                "workspace %s refused starter files: %s",
                workspace_id,
                ", ".join(f"{refusal.path} ({refusal.reason})" for refusal in placement.refused),
            )
        warm_later(get_backend(), worth_warming_ahead(placement, files_sent))

    await db_session.exec(
        insert(StarterFilePlacement)
        .values(
            [
                {"id": get_id(), "workspace_id": workspace_id, "starter_file_id": starter_id}
                for starter_id in starter_ids
            ]
        )
        .on_conflict_do_nothing(index_elements=["workspace_id", "starter_file_id"])
    )
    await db_session.commit()


async def _placed(
    workspace_id: UUID, owner_id: UUID, files: Mapping[str, str]
) -> Sequence[tuple[placing.Placed, Mapping[str, str]]]:
    """Every file placed in one transaction, each with the files it was sent.

    One at a time when the set cannot be placed at once: two paths that are
    one path spelled two ways, or a file at a path another file needs as a
    folder. Each path is fine alone, so each lands or is refused on its own.
    """
    try:
        return [(await _additively(workspace_id, owner_id, files), files)]
    except placing.Unusable:
        return [
            (await _additively(workspace_id, owner_id, {path: text}), {path: text})
            for path, text in files.items()
        ]


async def _additively(
    workspace_id: UUID, owner_id: UUID, files: Mapping[str, str]
) -> placing.Placed:
    return await place(
        workspace=workspace_id,
        files=files,
        user=owner_id,
        prune=False,
        overwrite=False,
        warm=False,
    )
