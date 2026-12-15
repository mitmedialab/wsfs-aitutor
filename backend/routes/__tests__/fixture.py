"""Helpers for the route tests."""

from utils.jwt import create_token, decode_token
from conftest import TestSession
from database.models.user import User


from fastapi import APIRouter, HTTPException, status

from typing import Callable

from routes.auth import user_id_in_token_key

def get_url_to_route_method(router: APIRouter, method: Callable) -> str:
    """The path `router` serves the handler `method` at, so a test names a
    route by its function. Raises (as a 404) if the router has none."""
    method_name = method.__name__
    for route in router.routes:
        name = route.name  # type: ignore
        if name == method_name:
            return route.path.strip()  # type: ignore
    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND, detail="Route not found.")


async def add_user_and_get_auth_header(session: TestSession, email: str, platform_admin: bool = False):
    """A new user and an `Authorization` header for them, as a dict. Raises
    (as a 400) if the email is taken."""
    user = await User.Try_Create(session, User(email=email, platform_admin=platform_admin))
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="User already exists.")
    token = create_token({user_id_in_token_key: str(user.id)})
    header = {"Authorization": f"Bearer {token}"}
    return user, header
