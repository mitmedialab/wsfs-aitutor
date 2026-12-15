from datetime import datetime, UTC
from zoneinfo import ZoneInfo
from typing import Literal


def now(zone=UTC):
    """The current time, with its zone: UTC unless told."""
    return datetime.now(zone)


def date(
    year: int,
    month: int,
    day: int,
    zone: Literal["UTC", "America/New_York"],
    hour: int = 0,
    minute: int = 0,
    second: int = 0,
    microsecond: int = 0,
):
    """A moment on a wall clock in `zone`."""
    return datetime(
        year,
        month,
        day,
        hour,
        minute,
        second,
        microsecond,
        tzinfo=ZoneInfo(zone),
    )


def has_passed(query: datetime, target: datetime = now()):
    """Whether `target` is earlier than `query`: as of `query`, has `target`
    passed? `has_passed(now(), event.timestamp)` asks if an event has begun.

    Always pass `target`: its default is the moment this module was
    imported, not the moment of the call. See
    `test_has_passed_asks_whether_the_second_time_is_before_the_first`.
    """
    return target < query


def get_delta_days(query: datetime, target: datetime = now()):
    """Whole days from `target` to `query` (negative if `query` is earlier).
    Always pass `target`, as for `has_passed`."""
    return (query - target).days


def iso_to_datetime(iso: str):
    """An ISO 8601 string as a datetime, accepting a trailing `Z` for UTC.
    Without an offset it is naive."""
    iso = iso.replace("Z", "+00:00")
    return datetime.fromisoformat(iso)


def datetime_to_iso(dt: datetime):
    """`dt` as ISO 8601."""
    return dt.isoformat()
