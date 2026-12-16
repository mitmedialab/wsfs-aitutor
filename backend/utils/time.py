from datetime import datetime, UTC
from zoneinfo import ZoneInfo
from typing import Literal


def now(zone=UTC):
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
    return target < query


def get_delta_days(query: datetime, target: datetime = now()):
    return (query - target).days


def iso_to_datetime(iso: str):
    iso = iso.replace("Z", "+00:00")
    return datetime.fromisoformat(iso)


def datetime_to_iso(dt: datetime):
    return dt.isoformat()
