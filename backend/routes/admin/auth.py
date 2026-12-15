from routes.dependencies import DBSessionDependency, AdminUserIDDependency
from utils.base58 import encode_uuid, decode_uuid, UUID
from fastapi import APIRouter

admin_prefix = "/admin"

router = APIRouter(prefix=admin_prefix)


@router.get("/check", operation_id="admin.check")
async def check_admin(db: DBSessionDependency, user_id: AdminUserIDDependency):
    return {"is_admin": True}


@router.get(
    "/encode",
    operation_id="admin.encode",
    description="From the UUID equivalent string to its base58 representation",
)
async def encode_id(uuid: str, user_id: AdminUserIDDependency) -> str:
    return encode_uuid(UUID(uuid))


@router.get(
    "/decode",
    operation_id="admin.decode",
    description="From base58, to the UUID equivalent string",
)
async def decode_id(encoded: str, user_id: AdminUserIDDependency) -> str:
    return str(decode_uuid(encoded))
