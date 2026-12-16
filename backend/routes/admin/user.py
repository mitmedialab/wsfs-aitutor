from database.models.user import User, RoleType
from database.models.course_enrollment import CourseEnrollment
from routes.admin.auth import admin_prefix
from routes.dependencies import DBSessionDependency, AdminUserIDDependency
from utils.base58 import encode_uuid, decode_uuid

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

router = APIRouter(prefix=admin_prefix)


class CreateUser:
    class Request(BaseModel):
        email: str
        role: RoleType

    class Response(BaseModel):
        id: str


@router.post("/user/create", operation_id="user.create")
async def create_user(
    request: CreateUser.Request, db: DBSessionDependency, user_id: AdminUserIDDependency
) -> CreateUser.Response:
    user = await User(email=request.email.lower(), role=request.role).get_or_create(
        db, lambda cls: cls.email == request.email
    )
    user_id = user.id
    if user.role != request.role:
        user.role = request.role
        await db.commit()
    return CreateUser.Response(id=encode_uuid(user_id))


class EnrollUser:
    class Request(BaseModel):
        user_id: str
        course_id: str

    class Response(BaseModel):
        id: str


@router.post("/user/enroll", operation_id="user.enroll")
async def enroll_user(
    request: EnrollUser.Request, db: DBSessionDependency, user_id: AdminUserIDDependency
) -> EnrollUser.Response:
    user_id = decode_uuid(request.user_id)
    course_id = decode_uuid(request.course_id)
    enrollment = await CourseEnrollment(
        user_id=user_id, course_id=course_id
    ).get_or_create(
        db, lambda cls: cls.user_id == user_id, lambda cls: cls.course_id == course_id
    )
    return EnrollUser.Response(id=encode_uuid(enrollment.id))


@router.post("/user/enroll/drop", operation_id="user.drop.course")
async def drop_user(
    request: EnrollUser.Request, db: DBSessionDependency, user_id: AdminUserIDDependency
) -> EnrollUser.Response:
    user_id = decode_uuid(request.user_id)
    course_id = decode_uuid(request.course_id)
    enrollment = (
        await CourseEnrollment.Get(
            db,
            lambda cls: cls.user_id == user_id,
            lambda cls: cls.course_id == course_id,
        )
    ).one_or_none()
    if enrollment is None:
        raise HTTPException(status_code=404, detail="Enrollment not found")
    enrollment_id = enrollment.id
    await enrollment.delete(db)
    return EnrollUser.Response(id=encode_uuid(enrollment_id))


@router.get("/user/id", operation_id="user.get.id")
async def get_user_id(
    email: str, db: DBSessionDependency, admin_id: AdminUserIDDependency
) -> str:
    user = (await User.Get(db, lambda cls: cls.email == email)).one_or_none()
    if user is None:
        raise HTTPException(status_code=404, detail="User not found")
    return encode_uuid(user.id)
