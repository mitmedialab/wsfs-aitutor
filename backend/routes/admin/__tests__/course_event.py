"""Associating activities through the admin routes, and reading them back."""

from conftest import TestSession, TestClient, TestAdminHeader
from database.models.course_event import CourseEvent
from database.models.__tests__.relationships import test_family
from utils.base58 import encode_uuid, UUID
from routes.admin.course_event import GetCourseEventAssociations, AssociateCourseEvent


async def test_create_and_get_associations(test_session: TestSession, test_client: TestClient, test_admin_header: TestAdminHeader):
    setup = await test_family(test_session)

    async def associate(_from: CourseEvent, to: CourseEvent):
        request = AssociateCourseEvent.Request(support=encode_uuid(
            _from.id), target=encode_uuid(to.id))
        response = await test_client.post("/admin/course_event/associate", headers=[test_admin_header], json=request.model_dump())
        assert response.status_code == 200

    await associate(setup.grandparent, setup.parent)
    await associate(setup.parent, setup.child)

    async def get_associations(id: UUID):
        param_key = "course_event_id_str"
        return await test_client.get("/admin/course_event/associations", headers=[test_admin_header], params=[(param_key, encode_uuid(id))],)

    async def validate(_from: CourseEvent, to: CourseEvent):
        response = await get_associations(to.id)
        assert response.status_code == 200

        data = GetCourseEventAssociations.Response(**response.json())

        print(data)

        assert len(data.associations) == 1
        assert data.associations[0].course_event_id == encode_uuid(_from.id)

    await validate(setup.grandparent, setup.parent)
    await validate(setup.parent, setup.child)
