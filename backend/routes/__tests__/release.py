"""When an activity opens to students: its release.

Staff set a release as a wall clock reads it, `release_local`, in a time
zone, `time_zone`, and the server works out the instant, `released_at`
(`routes/admin/course_event.py`). Until then a student sees the activity
listed with its release, shown in that zone, and is refused it; staff open
it at any time. `timestamp` is only when the activity was made.
"""

from conftest import TestClient, TestSession
from database.models.course import Course
from database.models.course_event import CourseEvent
from routes.__tests__.opening import _open, tables
from routes.__tests__.roles import listed, someone
from utils.base58 import decode_uuid, encode_uuid
from utils.time import now

from fastapi import status
from sqlmodel import select

from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
import re


async def a_course(session: TestSession):
    course = await Course(name=f"Course {uuid4().hex}", description="").create(session)
    _, staff = await someone(session, (course, "instructor"))
    _, student = await someone(session, (course, "student"))
    return course, staff, student


async def create(test_client: TestClient, header, course: Course, **release):
    return await test_client.post(
        "/admin/course_event/create",
        headers=header,
        json={
            "course_id": encode_uuid(course.id),
            "name": f"Week {uuid4().hex[:8]}",
            "description": "",
            "chat_endpoint": "",
            "error_on_duplicate": True,
            **release,
        },
    )


async def stored(session: TestSession, encoded_id: str) -> CourseEvent:
    return (
        await session.exec(select(CourseEvent).where(CourseEvent.id == decode_uuid(encoded_id)))
    ).one()


def wall_clock(instant: datetime) -> str:
    """`instant` as a clock in UTC reads it, to the minute."""
    return instant.astimezone(UTC).strftime("%Y-%m-%dT%H:%M")


async def test_a_student_waits_for_the_release_in_its_own_time_zone(
    test_client: TestClient, test_session: TestSession
):
    """One wall-clock time, an hour ago on a clock in UTC, set in two zones:
    in UTC it has come, and in New York, hours behind, it hasn't."""
    await tables(test_session)
    course, staff, student = await a_course(test_session)
    an_hour_ago = wall_clock(now() - timedelta(hours=1))

    in_utc = await create(test_client, staff, course, release_local=an_hour_ago, time_zone="UTC")
    in_new_york = await create(
        test_client, staff, course, release_local=an_hour_ago, time_zone="America/New_York"
    )
    assert (in_utc.status_code, in_new_york.status_code) == (200, 200), in_new_york.text
    released_event = await stored(test_session, in_utc.json()["id"])
    waiting = await stored(test_session, in_new_york.json()["id"])

    entries = await listed(test_client, student, course)
    assert entries[encode_uuid(released_event.id)].available is True
    later = entries[encode_uuid(waiting.id)]
    assert later.available is False
    assert (later.time_zone, later.release_local) == ("America/New_York", an_hour_ago)

    assert (await _open(test_client, student, released_event)).status_code == status.HTTP_200_OK
    refusal = await _open(test_client, student, waiting)
    assert refusal.status_code == status.HTTP_403_FORBIDDEN
    shown = an_hour_ago.replace("T", " ")
    assert re.fullmatch(
        rf"This activity opens at {shown} E[SD]T \(America/New_York\)\.", refusal.json()["detail"]
    ), refusal.json()["detail"]

    staff_entries = await listed(test_client, staff, course)
    assert staff_entries[encode_uuid(waiting.id)].available is True
    assert (await _open(test_client, staff, waiting)).status_code == status.HTTP_200_OK


async def test_a_release_is_set_as_a_wall_clock_and_answered_with_its_offset(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    course, staff, _ = await a_course(test_session)

    winter = await create(
        test_client, staff, course, release_local="2027-01-05T09:00", time_zone="America/New_York"
    )
    summer = await create(
        test_client, staff, course, release_local="2027-07-05T09:00", time_zone="America/New_York"
    )

    assert {
        key: winter.json()[key] for key in ("released_at", "time_zone", "release_local")
    } == {
        "released_at": "2027-01-05T09:00:00-05:00",
        "time_zone": "America/New_York",
        "release_local": "2027-01-05T09:00",
    }
    assert summer.json()["released_at"] == "2027-07-05T09:00:00-04:00"
    assert (await stored(test_session, winter.json()["id"])).released_at == datetime(
        2027, 1, 5, 14, tzinfo=UTC
    )
    assert (await stored(test_session, summer.json()["id"])).released_at == datetime(
        2027, 7, 5, 13, tzinfo=UTC
    )


async def test_an_activitys_timestamp_is_when_it_was_made_not_when_it_opens(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    course, staff, _ = await a_course(test_session)
    before = now()

    creation = await create(test_client, staff, course, release_local="2030-01-05T09:00", time_zone="UTC")

    event = await stored(test_session, creation.json()["id"])
    assert event.released_at == datetime(2030, 1, 5, 9, tzinfo=UTC)
    assert before <= event.timestamp <= now()


async def test_a_release_left_out_is_now_in_utc(test_client: TestClient, test_session: TestSession):
    await tables(test_session)
    course, staff, student = await a_course(test_session)
    before = now()

    creation = await create(test_client, staff, course)

    event = await stored(test_session, creation.json()["id"])
    assert before <= event.released_at <= now()
    assert event.time_zone == "UTC"
    assert (await listed(test_client, student, course))[encode_uuid(event.id)].available is True


@pytest.mark.parametrize(
    "release, refusal",
    [
        ({"release_local": "2027-01-05T09:00", "time_zone": "Mars/Olympus"}, "Unknown time zone 'Mars/Olympus'"),
        ({"time_zone": "Eastern"}, "Unknown time zone 'Eastern'"),
        ({"release_local": "next Tuesday", "time_zone": "UTC"}, "is not a date and time"),
        ({"release_local": "2027-01-05T09:00-05:00", "time_zone": "UTC"}, "carries an offset"),
    ],
)
async def test_a_release_that_cannot_be_read_is_refused_saying_why(
    release: dict, refusal: str, test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    course, staff, _ = await a_course(test_session)

    creation = await create(test_client, staff, course, **release)

    assert creation.status_code == 422
    assert refusal in creation.json()["detail"]
    assert (await listed(test_client, staff, course)) == {}


async def test_an_old_zone_name_a_browser_gives_is_stored_as_its_name_now(
    test_client: TestClient, test_session: TestSession
):
    """Chrome names India's zone `Asia/Calcutta`, as CLDR does; IANA's name
    is `Asia/Kolkata`, which is what the server's zone database has."""
    await tables(test_session)
    course, staff, _ = await a_course(test_session)

    creation = await create(
        test_client, staff, course, release_local="2027-01-05T09:00", time_zone="Asia/Calcutta"
    )

    assert creation.status_code == 200, creation.text
    assert (creation.json()["time_zone"], creation.json()["released_at"]) == (
        "Asia/Kolkata",
        "2027-01-05T09:00:00+05:30",
    )
    assert (await stored(test_session, creation.json()["id"])).time_zone == "Asia/Kolkata"


async def test_a_wall_time_the_clocks_skip_lands_an_hour_later(
    test_client: TestClient, test_session: TestSession
):
    """02:30 on 14 March 2027 never happens in New York: the clocks go from
    01:59 EST to 03:00 EDT. It is read with the offset from before the
    change (`fold=0`), so it is stored as 03:30 EDT, and answered so."""
    await tables(test_session)
    course, staff, _ = await a_course(test_session)

    creation = await create(
        test_client, staff, course, release_local="2027-03-14T02:30", time_zone="America/New_York"
    )

    assert creation.json()["released_at"] == "2027-03-14T03:30:00-04:00"
    assert creation.json()["release_local"] == "2027-03-14T03:30"
    assert (await stored(test_session, creation.json()["id"])).released_at == datetime(
        2027, 3, 14, 7, 30, tzinfo=UTC
    )


async def test_a_wall_time_the_clocks_repeat_is_the_first_of_the_two(
    test_client: TestClient, test_session: TestSession
):
    """01:30 on 7 November 2027 happens twice in New York, in EDT and then
    in EST: it is the first."""
    await tables(test_session)
    course, staff, _ = await a_course(test_session)

    creation = await create(
        test_client, staff, course, release_local="2027-11-07T01:30", time_zone="America/New_York"
    )

    assert creation.json()["released_at"] == "2027-11-07T01:30:00-04:00"


async def test_staff_change_a_release_with_the_details_or_alone(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    course, staff, student = await a_course(test_session)
    creation = await create(test_client, staff, course, release_local="2099-01-05T09:00", time_zone="UTC")
    event_id = creation.json()["id"]

    details = await test_client.get(
        "/admin/course_event/update", params={"course_event_id_str": event_id}, headers=staff
    )
    assert {key: details.json()[key] for key in ("release_local", "time_zone", "released_at")} == {
        "release_local": "2099-01-05T09:00",
        "time_zone": "UTC",
        "released_at": "2099-01-05T09:00:00+00:00",
    }

    update = await test_client.post(
        "/admin/course_event/update",
        headers=staff,
        json={
            **details.json(),
            "course_event_id": event_id,
            "release_local": "2099-06-01T08:00",
            "time_zone": "Europe/Berlin",
        },
    )
    assert update.status_code == 200, update.text
    assert update.json()["released_at"] == "2099-06-01T08:00:00+02:00"

    alone = await test_client.post(
        "/admin/course_event/release",
        headers=staff,
        json={"course_event_id": event_id, "release_local": wall_clock(now() - timedelta(minutes=1)), "time_zone": "UTC"},
    )
    assert alone.status_code == 200, alone.text
    event = await stored(test_session, event_id)
    assert (event.time_zone, event.name) == ("UTC", details.json()["name"])
    assert (await listed(test_client, student, course))[event_id].available is True

    refusal = await test_client.post(
        "/admin/course_event/release",
        headers=student,
        json={"course_event_id": event_id, "release_local": "2099-01-05T09:00", "time_zone": "UTC"},
    )
    assert refusal.status_code == status.HTTP_403_FORBIDDEN


async def test_a_copy_reads_its_release_in_the_originals_zone_unless_told(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    course, staff, _ = await a_course(test_session)
    creation = await create(
        test_client, staff, course, release_local="2027-01-05T09:00", time_zone="Europe/Berlin"
    )

    async def copy(**release):
        response = await test_client.post(
            "/admin/course_event/clone",
            headers=staff,
            json={"course_event_id": creation.json()["id"], "name": f"Copy {uuid4().hex[:8]}", **release},
        )
        assert response.status_code == 200, response.text
        return response.json()

    same_zone = await copy(release_local="2028-01-04T09:00")
    tokyo_copy = await copy(release_local="2028-01-04T09:00", time_zone="Asia/Tokyo")

    assert (same_zone["time_zone"], same_zone["released_at"]) == ("Europe/Berlin", "2028-01-04T09:00:00+01:00")
    assert (tokyo_copy["time_zone"], tokyo_copy["released_at"]) == ("Asia/Tokyo", "2028-01-04T09:00:00+09:00")


async def test_the_list_goes_by_release_not_by_when_each_was_made(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    course, staff, _ = await a_course(test_session)
    second = await create(test_client, staff, course, release_local="2027-02-01T09:00", time_zone="UTC")
    first = await create(test_client, staff, course, release_local="2027-01-01T09:00", time_zone="UTC")

    response = await test_client.get("/course-event/all", headers=staff)
    [listed_course] = [c for c in response.json()["courses"] if c["id"] == encode_uuid(course.id)]
    assert [a["id"] for a in listed_course["activities"]] == [first.json()["id"], second.json()["id"]]


async def test_the_preview_converts_a_release_without_storing_it(
    test_client: TestClient, test_session: TestSession
):
    await tables(test_session)
    course, staff, student = await a_course(test_session)

    async def preview(header, release_local: str, time_zone: str):
        return await test_client.get(
            "/admin/release",
            params={"release_local": release_local, "time_zone": time_zone},
            headers=header,
        )

    preview_text = await preview(staff, "2027-03-14T02:30", "America/New_York")
    assert preview_text.status_code == 200, preview_text.text
    assert preview_text.json() == {
        "released_at": "2027-03-14T03:30:00-04:00",
        "time_zone": "America/New_York",
        "release_local": "2027-03-14T03:30",
    }
    assert (await preview(staff, "2027-01-05T09:00", "Mars/Olympus")).status_code == 422
    assert (await preview(student, "2027-01-05T09:00", "UTC")).status_code == status.HTTP_403_FORBIDDEN
    assert (await listed(test_client, staff, course)) == {}


async def test_activities_made_at_once_each_get_their_own_slug_and_name(
    test_client: TestClient, test_session: TestSession
):
    """Made at once, alike: in four courses, one name gives four slugs, each
    one the activity's own; in one course, one name makes one activity."""
    import asyncio

    from database.models.course_event import CourseEventSlug

    await tables(test_session)
    courses = [await a_course(test_session) for _ in range(4)]
    name = f"Week {uuid4().hex[:8]}"

    async def create_named(course, staff):
        return await test_client.post(
            "/admin/course_event/create",
            headers=staff,
            json={
                "course_id": encode_uuid(course.id),
                "name": name,
                "description": "",
                "chat_endpoint": "",
                "error_on_duplicate": True,
            },
        )

    answers = await asyncio.gather(*(create_named(course, staff) for course, staff, _ in courses))
    assert [answer.status_code for answer in answers] == [200] * 4, [answer.text for answer in answers]
    slugs = {answer.json()["slug"] for answer in answers}
    assert len(slugs) == 4
    for answer in answers:
        slug_rows = (
            await test_session.exec(
                select(CourseEventSlug.slug).where(
                    CourseEventSlug.course_event_id == decode_uuid(answer.json()["id"])
                )
            )
        ).all()
        assert slug_rows == [answer.json()["slug"]]

    course, staff, _ = courses[0]
    repeats = await asyncio.gather(*(create_named(course, staff) for _ in range(3)))
    assert sorted(answer.status_code for answer in repeats) == [409, 409, 409]
    name = f"Lab {uuid4().hex[:8]}"
    other, others, _ = courses[1]
    one_course = await asyncio.gather(*(create_named(other, others) for _ in range(3)))
    assert sorted(answer.status_code for answer in one_course) == [200, 409, 409], [a.text for a in one_course]
