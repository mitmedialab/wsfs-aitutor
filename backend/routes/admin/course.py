from database.models.course import Course, TutorConfig, with_models
from llms.tutor.deployed import TUTOR
from routes import roles, settings_files
from routes.tutor_settings import require_offered
from routes.admin.auth import admin_prefix
from routes.dependencies import (
    DBSessionDependency,
    CourseAdminIDDependency,
    PlatformAdminIDDependency,
)
from utils.base58 import decode_uuid, encode_uuid

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
from sqlmodel import col, select

from typing import Any, List

router = APIRouter(prefix=admin_prefix)


class CreateCourse:
    class Request(BaseModel):
        name: str
        """Unique across the platform."""
        error_on_duplicate: bool = False
        """True: a name already taken is a 409. False: the course that has
        it is answered, as if just made."""

    class Response(BaseModel):
        id: str
        """The course's encoded id."""


@router.post("/course/create", operation_id="create.course")
async def create_course(
    request: CreateCourse.Request,
    db: DBSessionDependency,
    user_id: PlatformAdminIDDependency,
) -> CreateCourse.Response:
    """A course of this name, made unless there is one. Platform admins only."""
    name = request.name
    existing = (await Course.Get(db, lambda cls: cls.name == name)).one_or_none()
    if existing:
        if not request.error_on_duplicate:
            return CreateCourse.Response(id=encode_uuid(existing.id))
        raise HTTPException(status_code=409, detail="Course already exists")
    course = await Course(name=request.name, description=None).create(db)
    await settings_files.ensure("course", course.id, user_id)
    return CreateCourse.Response(id=encode_uuid(course.id))


class ListCourses:
    class Response(BaseModel):
        class Entry(BaseModel):
            id: str
            """The course's encoded id."""
            name: str

        courses: List[Entry]


@router.get("/course/list", operation_id="courses.list")
async def list_courses(
    db: DBSessionDependency, user_id: CourseAdminIDDependency
) -> ListCourses.Response:
    """Every course for a platform admin; for anybody else, the courses they
    staff."""
    query = select(Course)
    if not await roles.is_platform_admin(db, user_id):
        query = query.where(col(Course.id).in_(await roles.staffed_courses(db, user_id)))
    courses = await db.exec(query)
    return ListCourses.Response(
        courses=[
            ListCourses.Response.Entry(id=encode_uuid(course.id), name=course.name)
            for course in courses
        ]
    )


@router.get("/course/tutor-config/schema", operation_id="course.tutor_config.schema")
async def get_course_tutor_config_schema() -> dict[str, Any]:
    """`TutorConfig`'s JSON schema, with the models this server offers as the
    model's choices: what the admin page draws a course's tutor settings
    form from. Asks for no sign-in.

    Titled and described for the staff who read the form, not with the
    class's docstring, which is written for whoever reads the code."""
    schema = with_models(TutorConfig.model_json_schema(), list(TUTOR.offered))
    schema["title"] = "Tutor settings for the course"
    schema["description"] = (
        "How the tutor behaves in every activity of this course, as the course's settings.json "
        "holds it. An activity's own settings (its settings.json) hold over these, and anything "
        "not set here is the default. "
        "How the tutor teaches is not set here: write it in the course's TUTOR.md, in its "
        "course files, and in an activity's own TUTOR.md."
    )
    return schema


@router.get("/course/tutor-config", operation_id="course.tutor_config.get")
async def get_course_tutor_config(
    course_id: str,
    db: DBSessionDependency,
    user_id: CourseAdminIDDependency,
) -> TutorConfig:
    """How the tutor behaves across a course (`TutorConfig`): nothing set,
    when the course has set nothing. 403 unless the caller administers the
    course; 404 if there is no such course."""
    course_uuid = decode_uuid(course_id)
    await roles.require_course(db, user_id, course_uuid)
    course = await db.get(Course, course_uuid)
    if course is None:
        raise HTTPException(status_code=404, detail="Course not found")
    return TutorConfig(**course.tutor_config.model_dump()) if course.tutor_config is not None else TutorConfig()


class SetCourseTutorConfig:
    class Request(BaseModel):
        course_id: str
        """The course's encoded id."""
        config: TutorConfig
        """The whole of the new settings: a field left out is not set."""


@router.post("/course/tutor-config", operation_id="course.tutor_config.set")
async def set_course_tutor_config(
    request: SetCourseTutorConfig.Request,
    db: DBSessionDependency,
    user_id: CourseAdminIDDependency,
) -> TutorConfig:
    """Replace how the tutor behaves across a course, by writing it into the
    course's settings file (`routes.settings_files.edit`), and answer it as
    stored. Each activity's own settings hold over these
    (`routes/tutor_settings.py`). 403 unless the caller administers the
    course; 404 if there is none; 422 for a model the server does not offer."""
    course_uuid = decode_uuid(request.course_id)
    await roles.require_course(db, user_id, course_uuid)
    require_offered(request.config)
    if await db.get(Course, course_uuid) is None:
        raise HTTPException(status_code=404, detail="Course not found")
    config = request.config

    def change(data: dict[str, Any]) -> None:
        data["tutor"] = config.model_dump(mode="json", exclude_defaults=True)

    await settings_files.edit("course", course_uuid, user_id, change)
    db.expire_all()
    course = await db.get(Course, course_uuid)
    assert course is not None and course.tutor_config is not None
    return course.tutor_config
