"""Who may open an activity: a link opens exactly what the list offers.

`/course-event/all` lists the activities of a person's courses, minus those
blocked for them, and marks those a student must wait for (released later:
see `routes/__tests__/release.py`). Opening one by
link -- `/workspace/default` and `/workspace/create` -- follows the same rule
(`routes.roles.require_may_open`), so a link can't reach what the list hides
or what isn't open yet. An activity's description is for the people who
administer its course; a student gets it with their workspace.
"""

import pytest
from fastapi import status

from conftest import TestClient, TestSession
from database.models.course_event import CourseEventRoleAccessBlock, CourseEventSlug, CourseEventUserAccessBlock
from database.models.file_system import StarterFile, StarterFileMetaData
from database.sqlmodel_utils.management import create_tables_for_models
from routes import roles
from routes.__tests__.roles import course_with_events, listed, someone
from routes.__tests__.roles import tables as role_tables
from utils.base58 import encode_uuid

PAST, FUTURE = -1, 1


async def tables(session: TestSession):
    await role_tables(session)
    await create_tables_for_models(session, CourseEventSlug, StarterFile, StarterFileMetaData)


async def _open(test_client: TestClient, header, event):
    return await test_client.get(
        "/workspace/default", params={"slug_or_course_event_id": encode_uuid(event.id)}, headers=header
    )


async def _create(test_client: TestClient, header, event):
    return await test_client.post(
        "/workspace/create", json={"course_event_id": encode_uuid(event.id), "name": "default"}, headers=header
    )


CASES = {
    # who                                   when    block                  listed  opens   refusal
    "a student, once it is open": ("student", PAST, None, True, True, None),
    "a student, before its release": ("student", FUTURE, None, True, False, "opens at"),
    "its instructor, before its release": ("instructor", FUTURE, None, True, True, None),
    "its assistant, before its release": ("assistant", FUTURE, None, True, True, None),
    "a platform admin enrolled as a student, before its release": ("admin", FUTURE, None, True, True, None),
    "somebody not enrolled": (None, PAST, None, False, False, roles.NOT_ENROLLED),
    "a student blocked by name": ("student", PAST, "user", False, False, roles.NOT_FOR_YOU),
    "a student, when students are blocked": ("student", PAST, "student", False, False, roles.NOT_FOR_YOU),
    "its instructor, when students are blocked": ("instructor", PAST, "student", True, True, None),
}


@pytest.mark.parametrize("case", CASES)
async def test_a_link_opens_exactly_what_the_list_offers(case: str, test_client: TestClient, test_session: TestSession):
    who, when, block, is_listed, opens, refusal = CASES[case]
    await tables(test_session)
    course, [event] = await course_with_events(test_session, when)
    if who is None:
        user, header = await someone(test_session)
    elif who == "admin":
        user, header = await someone(test_session, (course, "student"), platform_admin=True)
    else:
        user, header = await someone(test_session, (course, who))
    if block == "user":
        await CourseEventUserAccessBlock(course_event_id=event.id, user_id=user.id).create(test_session)
    elif block is not None:
        await CourseEventRoleAccessBlock(course_event_id=event.id, role=block).create(test_session)

    entries, key = await listed(test_client, header, course), encode_uuid(event.id)
    assert (key in entries) is is_listed
    if is_listed:
        assert entries[key].available is opens

    for answer in (await _create(test_client, header, event), await _open(test_client, header, event)):
        if opens:
            assert answer.status_code == status.HTTP_200_OK, answer.text
        else:
            assert answer.status_code == status.HTTP_403_FORBIDDEN
            assert refusal in answer.json()["detail"]


async def test_a_block_holds_for_a_workspace_made_before_it(test_client: TestClient, test_session: TestSession):
    await tables(test_session)
    course, [event] = await course_with_events(test_session, PAST)
    user, header = await someone(test_session, (course, "student"))
    assert (await _open(test_client, header, event)).status_code == status.HTTP_200_OK

    await CourseEventUserAccessBlock(course_event_id=event.id, user_id=user.id).create(test_session)

    refusal = await _open(test_client, header, event)
    assert refusal.status_code == status.HTTP_403_FORBIDDEN
    assert refusal.json()["detail"] == roles.NOT_FOR_YOU


@pytest.mark.parametrize(
    "who, reads",
    [("student", False), ("instructor", True), ("instructor elsewhere", False), ("platform admin", True)],
)
async def test_an_activitys_description_is_for_whoever_administers_its_course(
    who: str, reads: bool, test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    course, [event] = await course_with_events(test_session, PAST)
    other, _ = await course_with_events(test_session, PAST)
    if who == "platform admin":
        _, header = await someone(test_session, platform_admin=True)
    elif who == "instructor elsewhere":
        _, header = await someone(test_session, (course, "student"), (other, "instructor"))
    else:
        _, header = await someone(test_session, (course, who))

    answer = await test_client.get(
        "/course-event/description", params={"course_event_id": encode_uuid(event.id)}, headers=header
    )

    assert answer.status_code == (status.HTTP_200_OK if reads else status.HTTP_403_FORBIDDEN)
