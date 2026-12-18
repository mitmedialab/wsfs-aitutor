from database.models.course_activity import (
    CourseActivity,
)
from routes.admin.auth import admin_prefix
from routes import filesystems, roles, settings_files
from routes.dependencies import DBSessionDependency, CourseAdminIDDependency
from routes.workspace import starter_files
from utils.base58 import decode_uuid
from wsfs import place as placing
from wsfs.backend import get_backend
from wsfs.main import place
from wsfs.place import Change

from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel


from typing import Any, Dict, List

router = APIRouter(prefix=admin_prefix)


class SetStarterFiles:
    class Entry(BaseModel):
        """One starter file."""

        content: str

    class Request(BaseModel):
        activity_id: str
        """The activity's encoded id."""
        starter_files: Dict[str, "SetStarterFiles.Entry"]
        """Every starter file the activity should have, by `/`-separated path
        in its files and in a student's work. A file not named here is no
        longer a starter file."""

    class Response(BaseModel):
        actions: List[str]
        """What was done, one line per file, for showing to the admin:
        `Created a.py`, `Updated a.py`, `No update to a.py`, `No longer a
        starter file: /activity/b.py`..."""


@router.post("/fs/starter_files", operation_id="post.admin.fs.starter")
async def populate_starter_files(
    request: SetStarterFiles.Request,
    db_session: DBSessionDependency,
    admin_id: CourseAdminIDDependency,
) -> SetStarterFiles.Response:
    """Make an activity's starter files exactly these: each is written into
    the activity's files (`/activity`) at its path, and the activity's
    settings name exactly these as its starter files (`settings_files.edit`).
    A file it named before and not now stays in `/activity`, no longer a
    starter file. One named before and now keeps what its settings show
    above it (`metadata`). 403 unless the caller administers the activity's
    course.

    WHAT REACHES A WORKSPACE. The server gives each workspace every starter
    file it has not been given yet, when its owner next opens it
    (`routes/workspace/starter_files.py`). So a new file reaches every
    workspace, old ones included, on its owner's next open. A file changed
    here changes no workspace that already has it. A file a student deleted
    is not given back.

    400, before anything changes, for paths no workspace could hold: an
    empty one, one spelled two ways, or a file at a path another file needs
    as a folder (`wsfs.place.parse_files`).
    """
    activity_id = decode_uuid(request.activity_id)
    await roles.require_activity(db_session, admin_id, activity_id)
    files = {path: entry.content for path, entry in request.starter_files.items()}
    try:
        targets = placing.parse_files(files)
    except placing.Unusable as unusable:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"No workspace could hold these starter files: {unusable}",
        ) from unusable
    if any(path == (settings_files.SETTINGS,) for path in targets):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"{settings_files.SETTINGS} is the activity's settings, not a starter file.",
        )
    await db_session.commit()

    workspace_id = await settings_files.ensure("activity", activity_id, admin_id)
    placement = await place(workspace=workspace_id, files=files, user=admin_id, warm=False)
    response = SetStarterFiles.Response(actions=[])
    change_words = {
        Change.CREATED: "Created",
        Change.WRITTEN: "Updated",
        Change.UNCHANGED: "No update to",
    }
    named_paths = {placing.join_path(path) for path in targets}
    for entry in placement.entries:
        if entry.path in named_paths:
            response.actions.append(f"{change_words.get(entry.change, 'Placed')} {entry.path}")
    for refused_path in placement.refused_paths:
        response.actions.append(f"Could not write {refused_path.path}: {refused_path.reason}")

    wanted_paths = [f"/activity/{placing.join_path(path)}" for path in targets]
    dropped_paths: list[str] = []

    def change(data: dict[str, Any]) -> None:
        before = {
            entry["path"]: entry
            for entry in data.get("starter_files", [])
            if isinstance(entry, dict) and isinstance(entry.get("path"), str)
        }
        dropped_paths.extend(path for path in before if path not in wanted_paths)
        data["starter_files"] = [before.get(path, {"path": path}) for path in wanted_paths]

    await settings_files.edit("activity", activity_id, admin_id, change)
    response.actions.extend(f"No longer a starter file: {path}" for path in dropped_paths)
    return response


@router.get("/fs/starter_files", operation_id="get.admin.fs.starter")
async def get_starter_files(
    activity_id: str,
    db_session: DBSessionDependency,
    admin_id: CourseAdminIDDependency,
) -> Dict[str, SetStarterFiles.Entry]:
    """An activity's starter files that hold text, by their path in a
    student's work: what its settings name in its files, folders opened out.
    403 unless the caller administers the activity's course."""
    activity = decode_uuid(activity_id)
    await roles.require_activity(db_session, admin_id, activity)
    config = await CourseActivity.Get_Config(db_session, activity)
    files_id = await filesystems.find(db_session, "activity", activity_id=activity)
    if config is None or files_id is None:
        return {}
    schema = get_backend().schema
    held_nodes = placing.held_paths(await schema.tree.nodes(db_session, files_id))
    found_entries: Dict[str, SetStarterFiles.Entry] = {}
    for path, node in starter_files.select_named_files(config.starter_files, held_nodes).items():
        text = await placing.text_of(schema, db_session, node)
        if text is not None:
            found_entries[placing.join_path(path)] = SetStarterFiles.Entry(content=text)
    return found_entries
