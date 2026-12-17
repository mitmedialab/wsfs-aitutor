"""The time helpers: `has_passed`, whose argument names don't say which way
round they go, and the zones staff set an activity's release in."""

from utils.time import (
    RENAMED_ZONES,
    has_passed,
    instant_to_wall_clock,
    iso_to_datetime,
    now,
    shown_in,
    wall_clock_to_instant,
    zone_named,
    zone_or_utc,
)

from datetime import UTC, datetime, timedelta, timezone

import pytest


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


def test_a_zone_the_database_lacks_is_refused_saying_what_to_give():
    for name in ("Mars/Olympus", "Eastern", "", "../etc/passwd"):
        with pytest.raises(ValueError, match="give an IANA name"):
            zone_named(name)
    assert zone_named("America/New_York").key == "America/New_York"
    assert zone_or_utc("Mars/Olympus").key == "UTC"


def test_a_wall_time_the_clocks_skip_lands_an_hour_later():
    """02:30 on spring-forward day in New York never happens: it is read
    with the offset from before the change, EST, which is 03:30 EDT."""
    instant = wall_clock_to_instant("2027-03-14T02:30", "America/New_York")

    assert instant == datetime(2027, 3, 14, 7, 30, tzinfo=UTC)
    assert instant_to_wall_clock(instant, "America/New_York") == "2027-03-14T03:30"


def test_a_wall_time_the_clocks_repeat_is_the_first_of_the_two():
    instant = wall_clock_to_instant("2027-11-07T01:30", "America/New_York")

    assert instant == datetime(2027, 11, 7, 5, 30, tzinfo=UTC)
    assert instant_to_wall_clock(instant, "America/New_York") == "2027-11-07T01:30"


def test_a_wall_clock_round_trips_through_its_instant():
    for zone in ("UTC", "America/New_York", "Asia/Kolkata", "Australia/Lord_Howe"):
        for wall in ("2027-01-05T09:00", "2027-07-05T23:45", "2027-07-05T23:45:30"):
            assert instant_to_wall_clock(wall_clock_to_instant(wall, zone), zone) == wall


def test_a_wall_clock_is_a_date_and_time_without_an_offset():
    with pytest.raises(ValueError, match="is not a date and time"):
        wall_clock_to_instant("tomorrow at nine", "UTC")
    with pytest.raises(ValueError, match="carries an offset"):
        wall_clock_to_instant("2027-01-05T09:00Z", "UTC")


def test_a_time_is_shown_on_its_zones_clock_with_the_zone_named():
    instant = datetime(2027, 1, 5, 14, tzinfo=UTC)

    assert shown_in(instant, "America/New_York") == "2027-01-05 09:00 EST (America/New_York)"
    assert shown_in(instant, "UTC") == "2027-01-05 14:00 UTC"


def test_an_old_zone_name_a_browser_gives_reads_as_the_zones_name_now():
    """Chrome offers `Asia/Calcutta`; a zone database without IANA's old
    names doesn't have it, and every name it maps to must be there."""
    assert zone_named("Asia/Calcutta").key == "Asia/Kolkata"
    assert zone_named("Europe/Kiev").key == "Europe/Kyiv"
    for old, current in RENAMED_ZONES.items():
        assert zone_named(current).key == current, old
