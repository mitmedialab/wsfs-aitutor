from database.models.course import WithCourseReference
from database.models.user import WithUserReference
from database.sqlmodel_utils.tablenames import tablename
from database.sqlmodel_utils.factory import Factory


class CourseEnrollment(
    WithUserReference,
    WithCourseReference,
    Factory,
    tablename("plural"),
    table=True,
):
    pass
