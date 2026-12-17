"""Changing an activity's details from the admin page, and when the change
holds."""

from conftest import TestAdminHeader, TestClient, TestCourseEvent, TestSession
from database.models.course_event import CourseEvent
from routes.admin.course_event import UpdateCourseEvent
from utils.base58 import encode_uuid

from fastapi import status


async def update(
    client: TestClient, header: TestAdminHeader, event: CourseEvent, *, peer2peer: bool
):
    request = UpdateCourseEvent.Request(
        course_event_id=encode_uuid(event.id),
        name=event.name,
        description=event.description,
        peer2peer=peer2peer,
        release_local="2027-01-05T09:00",
        time_zone="UTC",
    )
    response = await client.post(
        "/admin/course_event/update", headers=[header], json=request.model_dump()
    )
    assert response.status_code == status.HTTP_200_OK


async def test_an_update_changes_the_stored_details(
    test_client: TestClient,
    test_session: TestSession,
    test_admin_header: TestAdminHeader,
    test_course_event: TestCourseEvent,
):
    await update(test_client, test_admin_header, test_course_event, peer2peer=True)

    await test_session.refresh(test_course_event)
    assert test_course_event.peer_to_peer is True


async def test_turning_peer_to_peer_on_holds_from_the_next_request(
    test_client: TestClient,
    test_session: TestSession,
    test_admin_header: TestAdminHeader,
    test_course_event: TestCourseEvent,
):
    assert not await CourseEvent.Supports_Peer_to_Peer(test_session, test_course_event.id)

    await update(test_client, test_admin_header, test_course_event, peer2peer=True)

    assert await CourseEvent.Supports_Peer_to_Peer(test_session, test_course_event.id)
