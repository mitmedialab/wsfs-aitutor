from database.models.file_system import StarterFile, StarterFileMetaData
from database.models.course_event import (
    CourseEvent,
)
from routes.admin.auth import admin_prefix
from routes import roles
from routes.dependencies import DBSessionDependency, CourseAdminIDDependency
from utils.base58 import decode_uuid
from wsfs import place as placing

from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel
from sqlmodel import select


from typing import Any, Dict, Literal, List, Sequence, Tuple

router = APIRouter(prefix=admin_prefix)


class SetStarterFiles:
    class Entry(BaseModel):
        """One starter file."""

        content: str
        metadata: str | None = None
        """Anything the instructor attaches to the file, as text. Left out,
        the file's metadata is removed."""

    class Request(BaseModel):
        course_event_id: str
        """The activity's encoded id."""
        starter_files: Dict[str, "SetStarterFiles.Entry"]
        """Every starter file the activity should have, by `/`-separated path.
        A file not named here is deleted."""

    class Response(BaseModel):
        actions: List[str]
        """What was done, one line per file and per metadata, for showing to
        the admin: `Created a.py`, `Updated a.py`, `No update to a.py`..."""


async def get_existing(
    course_event_id: str,
    db_session: DBSessionDependency,
) -> Sequence[Tuple[StarterFile, StarterFileMetaData | None]]:
    """An activity's starter files, each with its metadata or None."""
    return (
        await db_session.exec(
            select(StarterFile, StarterFileMetaData)
            .join(
                StarterFileMetaData,
                StarterFileMetaData.MatchToStarterFile(),
                isouter=True,
            )
            .join(CourseEvent, StarterFile.MatchToCourseEvent())
            .where(CourseEvent.id == decode_uuid(course_event_id))
        )
    ).all()


@router.post("/fs/starter_files", operation_id="post.admin.fs.starter")
async def populate_starter_files(
    request: SetStarterFiles.Request,
    db_session: DBSessionDependency,
    admin_id: CourseAdminIDDependency,
) -> SetStarterFiles.Response:
    """Make an activity's starter files exactly these: create, update and
    delete to match. 403 unless the caller administers the activity's course.

    WHAT REACHES A WORKSPACE. The server gives each workspace every starter
    file it has not been given yet, when its owner next opens it
    (`routes/workspace/starter_files.py`). So a file created here reaches
    every workspace, old ones included, on its owner's next open. A file
    updated here changes no workspace that already has it, and only
    workspaces given it from now on get the new text. A file deleted here
    stays in the workspaces that have it. A file a student deleted is not
    given back.

    400, before anything changes, for paths no workspace could hold: an
    empty one, one spelled two ways, or a file at a path another file needs
    as a folder (`wsfs.place.parsed`).
    """
    await roles.require_event(db_session, admin_id, decode_uuid(request.course_event_id))
    try:
        placing.parsed(
            {path: entry.content for path, entry in request.starter_files.items()}
        )
    except placing.Unusable as unusable:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"No workspace could hold these starter files: {unusable}",
        ) from unusable
    existing = await get_existing(request.course_event_id, db_session)

    response = SetStarterFiles.Response(actions=[])

    existing_paths = {file.path for [file, _] in existing}

    for file, metadata in existing:
        if file.path not in request.starter_files:
            await file.delete(db_session)
            response.actions.append(f"Deleted {file.path}")
        else:
            file_request = request.starter_files[file.path]
            if file.content != file_request.content:
                file.content = file_request.content
                await db_session.commit()
                response.actions.append(f"Updated {file.path}")
            else:
                response.actions.append(f"No update to {file.path}")

            # Update metadata
            if file_request.metadata is not None:
                if metadata is None:
                    await StarterFileMetaData(
                        starter_file_id=file.id,
                        content=file_request.metadata,
                    ).create(db_session)
                    response.actions.append(f"Created metadata for {file.path}")
                elif metadata.content != file_request.metadata:
                    metadata.content = file_request.metadata
                    await db_session.commit()
                    response.actions.append(f"Updated metadata for {file.path}")
                else:
                    response.actions.append(f"No update to metadata for {file.path}")
            else:
                if metadata is not None:
                    await metadata.delete(db_session)
                    response.actions.append(f"Deleted metadata for {file.path}")

    for path, content in request.starter_files.items():
        if path not in existing_paths:
            new_file = await StarterFile(
                course_event_id=decode_uuid(request.course_event_id),
                path=path,
                content=content.content,
            ).create(db_session)
            response.actions.append(f"Created {new_file.path}")
            if content.metadata is not None:
                await StarterFileMetaData(
                    starter_file_id=new_file.id,
                    content=content.metadata,
                ).create(db_session)
                response.actions.append(f"Created metadata for {new_file.path}")

    return response


@router.get("/fs/starter_files", operation_id="get.admin.fs.starter")
async def get_starter_files(
    course_event_id: str,
    db_session: DBSessionDependency,
    admin_id: CourseAdminIDDependency,
) -> Dict[str, SetStarterFiles.Entry]:
    """An activity's starter files, by path. 403 unless the caller
    administers the activity's course."""
    await roles.require_event(db_session, admin_id, decode_uuid(course_event_id))
    existing = await get_existing(course_event_id, db_session)

    return {
        file.path: SetStarterFiles.Entry(
            content=file.content,
            metadata=metadata.content if metadata is not None else None,
        )
        for file, metadata in existing
    }
