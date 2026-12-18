from database.models.user import User
from routes.dependencies import DBSessionDependency, UserIDDependency

from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel
from sqlmodel import select
from utils.base58 import encode_uuid


router = APIRouter(prefix="/user")


class UserInfo:
    class Response(BaseModel):
        platform_admin: bool
        """The one role a user has outside a course. What they are in a
        course is on their enrollment there."""
        email: str
        """A guest's is made up (`guest-…@guest.invalid`): show `guest` instead."""
        guest: bool = False
        """Signed in by opening a guest link, with no account of their own
        (`routes/workspace/guest_links.py`)."""
        encoded_id: str
        """Who is signed in, as the rest of the API names users.

        THE VIEWER, NOT THE OWNER. A shared workspace's own response carries
        its owner's id; anything that has to name the person at the keyboard
        -- a survey link, say -- reads it from here.
        """


@router.get("/info", operation_id="user.info")
async def get_info(db_session: DBSessionDependency, user_id: UserIDDependency) -> UserInfo.Response:
    """Who is signed in. 400 if their account no longer exists, though their
    access token still stands."""
    result = (
        await db_session.exec(select(User.platform_admin, User.email, User.guest).where(User.id == user_id))
    ).one_or_none()
    if result is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="User not found.")
    platform_admin, email, guest = result
    return UserInfo.Response(
        email=email,
        guest=guest,
        platform_admin=platform_admin,
        encoded_id=encode_uuid(user_id),
    )
