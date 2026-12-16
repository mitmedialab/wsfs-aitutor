from database.models.user import User, RoleType
from routes.dependencies import DBSessionDependency, UserIDDependency

from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel
from sqlmodel import select
from utils.base58 import encode_uuid


router = APIRouter(prefix="/user")


class UserInfo:
    class Response(BaseModel):
        # NOTE: Currently the database model (User) does not have this enum constraint
        role: RoleType
        email: str
        encoded_id: str
        """Who is signed in, as the rest of the API names users.

        THE VIEWER, NOT THE OWNER. A shared workspace's own response carries
        its owner's id; anything that has to name the person at the keyboard
        -- a survey link, say -- reads it from here.
        """


@router.get("/info", operation_id="user.info")
async def get_info(db_session: DBSessionDependency, user_id: UserIDDependency) -> UserInfo.Response:
    result = (await db_session.exec(select(User.role, User.email).where(User.id == user_id))).one_or_none()
    if result is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="User not found.")
    role, email = result
    return UserInfo.Response(
        email=email,
        role=role,  # type: ignore
        encoded_id=encode_uuid(user_id),
    )
