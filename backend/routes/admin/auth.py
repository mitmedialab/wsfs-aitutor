from routes import roles
from routes.dependencies import (
    DBSessionDependency,
    CourseAdminIDDependency,
    PlatformAdminIDDependency,
)
from utils.base58 import encode_uuid, decode_uuid, UUID
from fastapi import APIRouter
from pydantic import BaseModel

admin_prefix = "/admin"

router = APIRouter(prefix=admin_prefix)


class AdminCheck:
    class Response(BaseModel):
        platform_admin: bool
        """True: every panel. False: this user staffs a course, and gets that
        course's panels (the routes answer only for the courses they staff)."""


@router.get("/check", operation_id="admin.check")
async def check_admin(
    db: DBSessionDependency, user_id: CourseAdminIDDependency
) -> AdminCheck.Response:
    """403 unless the admin page has something for this user."""
    return AdminCheck.Response(platform_admin=await roles.is_platform_admin(db, user_id))


@router.get(
    "/encode",
    operation_id="admin.encode",
    description="From the UUID equivalent string to its base58 representation",
)
async def encode_id(uuid: str, user_id: PlatformAdminIDDependency) -> str:
    return encode_uuid(UUID(uuid))


@router.get(
    "/decode",
    operation_id="admin.decode",
    description="From base58, to the UUID equivalent string",
)
async def decode_id(encoded: str, user_id: PlatformAdminIDDependency) -> str:
    return str(decode_uuid(encoded))
