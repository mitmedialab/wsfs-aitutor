from database.models.user import User
from database.models.course_enrollment import CourseEnrollment, CourseRole
from routes.admin.auth import admin_prefix
from routes.dependencies import (
    DBSessionDependency,
    PlatformAdminIDDependency,
    TokenClaimsDependency,
    refuse_agent_sessions,
)
from utils.base58 import encode_uuid, decode_uuid

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel
from sqlalchemy.dialects.postgresql import insert
from sqlmodel import col, select

from database.sqlmodel_utils.associations import get_id
from sqlmodel.ext.asyncio.session import AsyncSession

router = APIRouter(prefix=admin_prefix)


class CreateUser:
    class Request(BaseModel):
        email: str
        """Stored lowercased, as every sign-in lowercases what it is given."""
        platform_admin: bool | None = None
        """Make (True) or unmake (False) a platform admin. Left out, a new
        user isn't one and an existing user stays as they are -- so a roster
        import can't demote anybody. Course roles are given on enrollment."""

    class Response(BaseModel):
        id: str
        """The user's encoded id."""


@router.post("/user/create", operation_id="user.create")
async def create_user(
    request: CreateUser.Request,
    db: DBSessionDependency,
    user_id: PlatformAdminIDDependency,
    http: Request,
    claims: TokenClaimsDependency,
) -> CreateUser.Response:
    """The user with this email, made if there is none. Platform admins only.
    Emails are stored lowercased, and found whatever their case.

    An agent signed in as an admin may make users, but not say who is a
    platform admin: that would let it make an account that keeps an admin's
    reach after its own token is revoked. A guest (`User.guest`) is never
    made one (400): their account is anybody's who holds a guest link."""
    if request.platform_admin is not None:
        await refuse_agent_sessions(http, claims)
    email = request.email.lower()
    user = await User(
        email=email, platform_admin=bool(request.platform_admin)
    ).get_or_create(db, lambda cls: cls.email == email)
    user_id = user.id
    if request.platform_admin and user.guest:
        raise HTTPException(status_code=400, detail="A guest can't be made a platform admin.")
    if request.platform_admin is not None and user.platform_admin != request.platform_admin:
        user.platform_admin = request.platform_admin
        await db.commit()
    return CreateUser.Response(id=encode_uuid(user_id))


class EnrollUser:
    class Request(BaseModel):
        user_id: str
        """The user's encoded id."""
        course_id: str
        """The course's encoded id."""
        role: CourseRole = "student"
        """In this course. Enrolling somebody already enrolled gives them
        this role there."""

    class Response(BaseModel):
        id: str
        """The enrollment's encoded id."""


async def save_enrollment(
    db: AsyncSession, user_id: str, course_id: str, role: CourseRole
) -> CourseEnrollment:
    """Enroll, or change the role of an enrollment there already is. 400 for
    a guest (`User.guest`), who is enrolled nowhere."""
    user = decode_uuid(user_id)
    course = decode_uuid(course_id)
    if (await db.exec(select(User.guest).where(User.id == user))).one_or_none():
        raise HTTPException(
            status_code=400,
            detail="A guest can't be enrolled: they reach only the workspace a guest link let them into.",
        )
    # One statement, so two enrollments at once (or one racing an LTI
    # launch) leave one row, with the role the last of them gave.
    enrollment_id = (
        await db.exec(
            insert(CourseEnrollment)
            .values(id=get_id(), user_id=user, course_id=course, role=role)
            .on_conflict_do_update(index_elements=["user_id", "course_id"], set_={"role": role})
            .returning(col(CourseEnrollment.id))
        )
    ).one()[0]
    await db.commit()
    enrollment = await db.get(CourseEnrollment, enrollment_id, populate_existing=True)
    assert enrollment is not None
    return enrollment


@router.post("/user/enroll", operation_id="user.enroll")
async def enroll_user(
    request: EnrollUser.Request, db: DBSessionDependency, user_id: PlatformAdminIDDependency
) -> EnrollUser.Response:
    """Enroll a user in a course with a role, or change the role they have
    there. Platform admins only."""
    enrollment = await save_enrollment(db, request.user_id, request.course_id, request.role)
    return EnrollUser.Response(id=encode_uuid(enrollment.id))
