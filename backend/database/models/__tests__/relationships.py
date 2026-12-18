"""Associations between activities: each shows only the activity directly
supporting it, not that one's own supports."""

from conftest import TestSession
from database.models.__tests__.fixture import dummy_uuid
from database.models.course import Course
from database.models.course_activity import CourseActivity
from database.models.relationships import ActivityAssociation
from database.sqlmodel_utils.management import create_tables_for_models, refresh_all

from pydantic import BaseModel


async def test_family(test_session: TestSession):
    """Three activities in one new course. Also a helper: other tests call it
    for the family it returns."""
    await create_tables_for_models(test_session, Course, CourseActivity, ActivityAssociation)
    course = await Course(name=f"Test Course{dummy_uuid()}", description="").create(test_session)
    course_id = course.id

    grandparent = await CourseActivity(name=f"grandparent{dummy_uuid()}", course_id=course_id, chat_endpoint="").create(test_session)
    parent = await CourseActivity(name=f"parent{dummy_uuid()}", course_id=course_id, chat_endpoint="").create(test_session)
    child = await CourseActivity(name=f"child{dummy_uuid()}", course_id=course_id, chat_endpoint="").create(test_session)

    await refresh_all(test_session, grandparent, parent, child)

    class Return(BaseModel):
        grandparent: CourseActivity
        parent: CourseActivity
        child: CourseActivity

    return Return(grandparent=grandparent, parent=parent, child=child)


async def test_get_associated_activities(test_session: TestSession):
    family = await test_family(test_session)

    grandparent = family.grandparent
    parent = family.parent
    child = family.child

    await refresh_all(test_session, grandparent, parent, child)
    grandparent_to_parent = await ActivityAssociation(activity_id=parent.id, supporting_activity_id=grandparent.id).create(test_session)
    await refresh_all(test_session, grandparent, parent, child)
    parent_to_child = await ActivityAssociation(activity_id=child.id, supporting_activity_id=parent.id).create(test_session)

    await refresh_all(test_session, grandparent, parent, child, grandparent_to_parent, parent_to_child)

    associations = await ActivityAssociation.Get_Associations(test_session, grandparent.id)

    assert len(associations) == 0

    associations = await ActivityAssociation.Get_Associations(test_session, parent.id)

    assert len(associations) == 1
    assert associations[0].id == grandparent.id

    associations = await ActivityAssociation.Get_Associations(test_session, child.id)

    assert len(associations) == 1
    assert associations[0].id == parent.id
