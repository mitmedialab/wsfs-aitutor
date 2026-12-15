from database.models.course import Course
from database.models.course_enrollment import CourseEnrollment
from routes.admin.auth import admin_prefix
from routes.dependencies import DBSessionDependency, AdminUserIDDependency
from utils.base58 import encode_uuid, decode_uuid

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
from sqlmodel import select

from typing import List

router = APIRouter(prefix=admin_prefix)


class CreateCourse:
    class Request(BaseModel):
        name: str
        error_on_duplicate: bool = False

    class Response(BaseModel):
        id: str


@router.post("/course/create", operation_id="create.course")
async def create_course(
    request: CreateCourse.Request,
    db: DBSessionDependency,
    user_id: AdminUserIDDependency,
) -> CreateCourse.Response:
    name = request.name
    existing = (await Course.Get(db, lambda cls: cls.name == name)).one_or_none()
    if existing:
        if not request.error_on_duplicate:
            return CreateCourse.Response(id=encode_uuid(existing.id))
        raise HTTPException(status_code=409, detail="Course already exists")
    course = await Course(name=request.name, description=None).create(db)
    return CreateCourse.Response(id=encode_uuid(course.id))


class ListCourses:
    class Response(BaseModel):
        class Entry(BaseModel):
            id: str
            name: str

        courses: List[Entry]


@router.get("/course/list", operation_id="courses.list")
async def list_courses(
    db: DBSessionDependency, user_id: AdminUserIDDependency
) -> ListCourses.Response:
    courses = await db.exec(select(Course))
    return ListCourses.Response(
        courses=[
            ListCourses.Response.Entry(id=encode_uuid(course.id), name=course.name)
            for course in courses
        ]
    )


class Enroll:
    class Request(BaseModel):
        user_id: str
        course_id: str

    class Response(BaseModel):
        id: str


@router.post("/course/enroll", operation_id="course.enroll")
async def enroll_in_course(
    request: Enroll.Request, db: DBSessionDependency, user_id: AdminUserIDDependency
):
    course_id = decode_uuid(request.course_id)
    user_id = decode_uuid(request.user_id)
    enrollment = await CourseEnrollment(
        course_id=course_id, user_id=user_id
    ).get_or_create(
        db, lambda cls: cls.course_id == course_id, lambda cls: cls.user_id == user_id
    )
    return Enroll.Response(id=encode_uuid(enrollment.id))
