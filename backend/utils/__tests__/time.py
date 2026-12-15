"""The time helpers, whose argument names don't say which way round they go."""

from utils.time import has_passed, iso_to_datetime, now

from datetime import timedelta, timezone


def test_has_passed_asks_whether_the_second_time_is_before_the_first():
    current = now()
    yesterday = current - timedelta(days=1)

    assert has_passed(current, yesterday)
    assert not has_passed(yesterday, current)
    # the same moment has not passed yet
    assert not has_passed(current, current)


def test_iso_to_datetime_takes_a_z_as_utc():
    assert iso_to_datetime("2026-01-05T09:00:00Z").utcoffset() == timedelta(0)
    assert iso_to_datetime("2026-01-05T09:00:00Z").tzinfo == timezone.utc
