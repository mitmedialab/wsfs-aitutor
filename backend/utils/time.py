from datetime import datetime, UTC
from functools import cache
from zoneinfo import ZoneInfo, available_timezones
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


@cache
def _zone_names() -> frozenset[str]:
    return frozenset(available_timezones())


RENAMED_ZONES: dict[str, str] = {
    "Africa/Asmera": "Africa/Asmara",
    "America/Buenos_Aires": "America/Argentina/Buenos_Aires",
    "America/Catamarca": "America/Argentina/Catamarca",
    "America/Cordoba": "America/Argentina/Cordoba",
    "America/Godthab": "America/Nuuk",
    "America/Indianapolis": "America/Indiana/Indianapolis",
    "America/Jujuy": "America/Argentina/Jujuy",
    "America/Louisville": "America/Kentucky/Louisville",
    "America/Mendoza": "America/Argentina/Mendoza",
    "Asia/Calcutta": "Asia/Kolkata",
    "Asia/Katmandu": "Asia/Kathmandu",
    "Asia/Rangoon": "Asia/Yangon",
    "Asia/Saigon": "Asia/Ho_Chi_Minh",
    "Atlantic/Faeroe": "Atlantic/Faroe",
    "Europe/Kiev": "Europe/Kyiv",
    "Pacific/Enderbury": "Pacific/Kanton",
    "Pacific/Ponape": "Pacific/Pohnpei",
    "Pacific/Truk": "Pacific/Chuuk",
}
"""Old names of zones that browsers still give, and the names IANA gives
them now. Browsers name zones as CLDR does, and CLDR kept these old names
(`Intl.supportedValuesOf("timeZone")` in Chrome and Node lists
`Asia/Calcutta`, not `Asia/Kolkata`); a zone database without IANA's
`backward` file, such as Debian's since 13 (it moved to `tzdata-legacy`),
doesn't have them. These are the 18 such names Node 24 lists."""


def zone_named(name: str) -> ZoneInfo:
    """The IANA time zone called `name`: `America/New_York`, `UTC`. An old
    name a browser gives is read as the zone's name now (`RENAMED_ZONES`),
    so the answer's `key` is the name to store.

    `ValueError`, saying what to give instead, for a name the server's zone
    database doesn't have (`Mars/Olympus`, `Eastern`, an empty string).
    """
    current = RENAMED_ZONES.get(name, name)
    if current not in _zone_names():
        raise ValueError(
            f"Unknown time zone {name!r}: give an IANA name, such as America/New_York or UTC."
        )
    return ZoneInfo(current)


def zone_or_utc(name: str) -> ZoneInfo:
    """`zone_named(name)`, or UTC for a name the zone database no longer
    has: for SHOWING a zone stored earlier, where refusing helps nobody."""
    try:
        return zone_named(name)
    except ValueError:
        return ZoneInfo("UTC")


def shown_in(instant: datetime, zone: str) -> str:
    """`instant` as a person reads it on a clock in `zone`, with the zone
    named: `2027-01-05 09:00 EST (America/New_York)`; `2027-01-05 14:00
    UTC` when the zone's abbreviation is its name."""
    place = zone_or_utc(zone)
    local = instant.astimezone(place)
    abbreviation = local.strftime("%Z")
    zone_suffix = "" if abbreviation == place.key else f" ({place.key})"
    return f"{local:%Y-%m-%d %H:%M} {abbreviation}{zone_suffix}"


def wall_clock_to_instant(wall_clock: str, zone: str) -> datetime:
    """The instant at which a clock in `zone` reads `wall_clock`
    (`2027-01-05T09:00`; seconds optional), in UTC.

    `ValueError` for an unknown zone, for text that isn't a date and time,
    and for one that carries its own offset: `zone` says where the clock is.

    Twice a year a wall time doesn't name exactly one instant, and this
    picks one the same way every time (Python's `fold=0`):

    - a time that comes twice, as 01:30 does when the clocks go back, is the
      FIRST of the two, before the change;
    - a time that never comes, as 02:30 doesn't when the clocks go forward,
      is read with the offset from before the change, so it lands an hour
      later on the clock: 02:30 on spring-forward day in New York is 03:30
      daylight time. `instant_to_wall_clock` then reads 03:30, which is how
      staff see what was stored.

    See `test_a_wall_time_the_clocks_skip_lands_an_hour_later`.
    """
    place = zone_named(zone)
    try:
        local = datetime.fromisoformat(wall_clock)
    except ValueError:
        raise ValueError(
            f"{wall_clock!r} is not a date and time: give one as 2027-01-05T09:00."
        ) from None
    if local.tzinfo is not None:
        raise ValueError(
            f"{wall_clock!r} carries an offset: give the time as a clock in "
            "the time zone reads it, without one (2027-01-05T09:00)."
        )
    return local.replace(tzinfo=place, fold=0).astimezone(UTC)


def instant_to_wall_clock(instant: datetime, zone: str) -> str:
    """What a clock in `zone` reads at `instant`, to the minute
    (`2027-01-05T09:00`), or to the second if it has seconds. The other way
    from `wall_clock_to_instant`. `ValueError` for an unknown zone."""
    local = instant.astimezone(zone_named(zone))
    return local.replace(tzinfo=None, microsecond=0).isoformat(
        timespec="minutes" if local.second == 0 else "seconds"
    )
