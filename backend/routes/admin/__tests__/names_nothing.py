"""An admin's request that names something there isn't, or says nothing where
something is needed, is answered 404 or 422: a mistake in what was asked, and
not a fault here, which a 500 says it is and `cli/alert.sh` counts."""

from uuid import uuid4

import pytest

from conftest import TestClient, TestSession
from routes.admin.__tests__.scoping import course_with_event, someone, tables
from utils.base58 import encode_uuid

NOBODY = encode_uuid(uuid4())
"""Well formed, and nobody's: a user, course or activity deleted meanwhile."""

ASKED = {
    "enroll nobody": ("/admin/user/enroll", {"user_id": NOBODY, "course_id": "{course}", "role": "student"}, 404),
    "enroll nowhere": ("/admin/user/enroll", {"user_id": "{admin}", "course_id": NOBODY, "role": "student"}, 404),
    "an activity in no course": ("/admin/activity/create", {"course_id": NOBODY, "name": "n"}, 404),
    "beside no activity": ("/admin/activity/associate", {"support": NOBODY, "target": "{activity}"}, 404),
    "block nobody": (
        "/admin/activity/block",
        {"activity_id": "{activity}", "type": "user", "value": NOBODY, "action": "add"},
        404,
    ),
    "block no activity": (
        "/admin/activity/block",
        {"activity_id": NOBODY, "type": "role", "value": "student", "action": "add"},
        404,
    ),
    "a course with no name": ("/admin/course/create", {"name": " "}, 422),
    "settings of no activity": (f"/admin/workspace/config?activity_id={NOBODY}", None, 404),
    "starter files of no activity": (f"/admin/fs/starter_files?activity_id={NOBODY}", None, 404),
    "an id that is none": ("/admin/encode?uuid=x", None, 404),
}


@pytest.mark.parametrize("asked", ASKED)
async def test_what_isnt_there_is_said_not_to_be(test_client: TestClient, test_session: TestSession, asked: str):
    await tables(test_session)
    course, activity = await course_with_event(test_session)
    admin, header = await someone(test_session, None, None, platform_admin=True)
    ids = {"{course}": course.id, "{activity}": activity.id, "{admin}": admin.id}
    url, body, expected = ASKED[asked]

    if body is None:
        answer = await test_client.get(url, headers=header)
    else:
        said = {key: encode_uuid(ids[value]) if value in ids else value for key, value in body.items()}
        answer = await test_client.post(url, json=said, headers=header)

    assert answer.status_code == expected, answer.text
