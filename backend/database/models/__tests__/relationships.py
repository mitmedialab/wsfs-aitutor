"""Associations between activities: each shows only the activity directly
supporting it, not that one's own supports."""

from conftest import TestSession
from database.models.__tests__.fixture import dummy_uuid
from database.models.course import Course
from database.models.course_event import CourseEvent
from database.models.relationships import CoursEventAssociation
from database.sqlmodel_utils.management import create_tables_for_models, refresh_all

from pydantic import BaseModel


async def test_family(test_session: TestSession):
    """Three activities in one new course. Also a helper: other tests call it
    for the family it returns."""
    await create_tables_for_models(test_session, Course, CourseEvent, CoursEventAssociation)
    course = await Course(name=f"Test Course{dummy_uuid()}", description="").create(test_session)
    course_id = course.id

    grandparent = await CourseEvent(name=f"grandparent{dummy_uuid()}", course_id=course_id, description="", chat_endpoint="").create(test_session)
    parent = await CourseEvent(name=f"parent{dummy_uuid()}", course_id=course_id, description="", chat_endpoint="").create(test_session)
    child = await CourseEvent(name=f"child{dummy_uuid()}", course_id=course_id, description="", chat_endpoint="").create(test_session)

    await refresh_all(test_session, grandparent, parent, child)

    class Return(BaseModel):
        grandparent: CourseEvent
        parent: CourseEvent
        child: CourseEvent

    return Return(grandparent=grandparent, parent=parent, child=child)


async def test_get_associated_course_events(test_session: TestSession):
    family = await test_family(test_session)

    grandparent = family.grandparent
    parent = family.parent
    child = family.child

    await refresh_all(test_session, grandparent, parent, child)
    grandparent_to_parent = await CoursEventAssociation(course_event_id=parent.id, supporting_course_event_id=grandparent.id).create(test_session)
    await refresh_all(test_session, grandparent, parent, child)
    parent_to_child = await CoursEventAssociation(course_event_id=child.id, supporting_course_event_id=parent.id).create(test_session)

    await refresh_all(test_session, grandparent, parent, child, grandparent_to_parent, parent_to_child)

    associations = await CoursEventAssociation.Get_Associations(test_session, grandparent.id)

    assert len(associations) == 0

    associations = await CoursEventAssociation.Get_Associations(test_session, parent.id)

    assert len(associations) == 1
    assert associations[0].id == grandparent.id

    associations = await CoursEventAssociation.Get_Associations(test_session, child.id)

    assert len(associations) == 1
    assert associations[0].id == parent.id
