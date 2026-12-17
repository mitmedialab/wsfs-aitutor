"""Who a launch signs in, and where it lands.

WHO. A platform's user is its `sub`, linked once to an account here
(`LtiPerson`), and every later launch signs in to that account -- unless it
is an ADMIN's, which is never signed in to from a course, however it came to
be one. On a first launch, the email the platform sends counts only if an
administrator trusts the platform to say whose email is whose (`trust_email`,
off until turned on):

- trusted, an email that belongs to an account here is that account, unless
  it is an admin's; one that belongs to none names the new account.
- not trusted, the email names nothing: the new account gets a made-up
  address that cannot receive mail (`lti-…@lti.invalid`), so an email the
  platform merely claims never becomes the address the other sign-ins, and
  the admin pages, take an account to be. An email that already has an
  account is refused rather than given a second, so nobody's work is split
  across two without an administrator deciding.

A platform that sends no email gets the made-up address too.

NEVER A GUEST'S. An account a guest link made (`User.guest`) is not signed
in to from a course, nor enrolled by a launch: it is anybody's who held
the link, and is meant to reach that one workspace and nothing else.

WHAT ROLE. None that the launch names. A new account is no platform admin,
and an enrolment a launch makes is as a `student`, whatever roles the LMS
sends: an LMS's Instructor is not trusted to be one here, and staff of a
course may see its activities early and join its students' workspaces. An
administrator gives course roles, as for any account. A launch never changes
a role: not an account's platform-admin flag, nor an enrolment's role
(`test_a_launch_never_changes_a_role`).

WHERE. The launch's course in the platform (its *context*, in the launch's
deployment) is remembered,
and enrols people only once an administrator has connected it to a course
here. The link's custom parameter `activity` (or an `activity` in the URL the
link targets) names the course event to open.

TWO AT ONCE -- a class clicking a new link together, or a double click -- take
turns: what each would make (an account, a course, an enrolment) is decided
under a lock on its name, held until the transaction ends, so the second
finds what the first made. Enrolments have no unique constraint to fall back
on, and a second enrolment breaks the course for that person.
"""

from __future__ import annotations

import hashlib
from typing import Literal
from urllib.parse import parse_qs, urlencode, urlsplit

from sqlalchemy.exc import IntegrityError
from sqlmodel import col, func, select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.models.course_enrollment import CourseEnrollment
from database.models.course_event import CourseEvent, CourseEventSlug
from database.models.user import User
from database.sqlmodel_utils.associations import ID
from lti.launch import Launch, Refused
from lti.models import LtiContext, LtiPerson, LtiPlatform
from utils.time import now

def made_up_email(platform_id: ID, sub: str) -> str:
    """The address an account gets when its platform's email is not
    trusted: the same for the same person, and unable to receive mail."""
    digest = hashlib.sha256(f"{platform_id}:{sub}".encode()).hexdigest()[:24]
    return f"lti-{digest}@lti.invalid"


async def _one_at_a_time(session: AsyncSession, *named: object) -> None:
    """Wait for, and hold until this transaction ends, the lock on `named`."""
    key = ":".join(str(part) for part in named)
    await session.exec(select(func.pg_advisory_xact_lock(func.hashtextextended(key, 0))))


async def _linked(session: AsyncSession, platform_id: ID, sub: str) -> User | None:
    return (
        await session.exec(
            select(User)
            .join(LtiPerson, col(LtiPerson.user_id) == col(User.id))
            .where(col(LtiPerson.platform_id) == platform_id)
            .where(col(LtiPerson.sub) == sub)
        )
    ).first()


ADMIN_REFUSED = (
    "This is an administrator's account here, which can't be signed in to from a "
    "course. Sign in to this site directly."
)

GUEST_REFUSED = "This is a guest's account here, which can't be signed in to from a course."


async def person(session: AsyncSession, platform: LtiPlatform, launch: Launch) -> User:
    """The account this launch signs in, made or matched on a first launch."""
    platform_id, platform_name, trusted = platform.id, platform.name, platform.trust_email
    await _one_at_a_time(session, "lti-person", platform_id, launch.sub)
    found = await _linked(session, platform_id, launch.sub)
    if found is not None:
        if found.platform_admin:
            raise Refused(ADMIN_REFUSED, 403)
        if found.guest:
            raise Refused(GUEST_REFUSED, 403)
        await session.commit()
        return found

    email = (launch.email or "").strip().lower() or None
    # Sign-in lowercases emails, but an account made another way may not have:
    # every account the email could mean is considered, whatever its case.
    matches = (
        (await session.exec(select(User).where(func.lower(User.email) == email))).all() if email else []
    )
    if matches and not trusted:
        raise Refused(
            "An account with your email already exists here. Ask an administrator to "
            f"let {platform_name} sign you in to it.",
            409,
        )
    if any(match.platform_admin for match in matches):
        raise Refused(ADMIN_REFUSED, 403)
    if any(match.guest for match in matches):
        raise Refused(GUEST_REFUSED, 403)
    if len(matches) > 1:
        raise Refused(
            "More than one account here has your email. Ask an administrator to sort them out.",
            409,
        )
    if matches:
        user = matches[0]
    else:
        named = email if trusted and email else made_up_email(platform_id, launch.sub)
        user = User(email=named)
        session.add(user)
    session.add(LtiPerson(platform_id=platform_id, sub=launch.sub, user_id=user.id))
    try:
        await session.commit()
    except IntegrityError:
        # Its email was taken at this moment by an account made another way.
        await session.rollback()
        raise Refused("Your account here couldn't be made just now. Launch again.", 409)
    await session.refresh(user)
    return user


async def context(session: AsyncSession, platform: LtiPlatform, launch: Launch) -> LtiContext | None:
    """The launch's course in the platform, remembered (with its latest title)."""
    if launch.context_id is None:
        return None
    platform_id, deployment = platform.id, launch.deployment_id
    await _one_at_a_time(session, "lti-context", platform_id, deployment, launch.context_id)
    found = (
        await session.exec(
            select(LtiContext)
            .where(col(LtiContext.platform_id) == platform_id)
            .where(col(LtiContext.deployment_id) == deployment)
            .where(col(LtiContext.context_id) == launch.context_id)
        )
    ).first()
    if found is None:
        found = LtiContext(platform_id=platform_id, deployment_id=deployment, context_id=launch.context_id)
    found.title = launch.context_title or found.title
    found.label = launch.context_label or found.label
    found.last_launch_at = now()
    session.add(found)
    await session.commit()
    await session.refresh(found)
    return found


async def enrol(session: AsyncSession, user: User, course_id: ID) -> None:
    """Enrol the user in the course as a `student`, unless they are enrolled
    there already, in whatever role. Commits. Refuses a guest, who is
    enrolled nowhere (403)."""
    if user.guest:
        raise Refused(GUEST_REFUSED, 403)
    user_id = user.id
    await _one_at_a_time(session, "enrol", user_id, course_id)
    enrolled = (
        await session.exec(
            select(CourseEnrollment.id)
            .where(col(CourseEnrollment.user_id) == user_id)
            .where(col(CourseEnrollment.course_id) == course_id)
        )
    ).first()
    if enrolled is None:
        session.add(CourseEnrollment(user_id=user_id, course_id=course_id))
    await session.commit()


def activity_of(launch: Launch) -> str | None:
    """The course event the link names: its `activity` custom parameter, or
    an `activity` in the URL it targets."""
    named = launch.custom.get("activity", "").strip()
    if named:
        return named
    query = parse_qs(urlsplit(launch.target_link_uri).query)
    return (query.get("activity") or [None])[0] or None


Landing = tuple[Literal["go"], str] | tuple[Literal["say"], str]
"""`("go", path)` to redirect to a page of the app; `("say", message)` to
tell the person something instead."""


async def landing(
    session: AsyncSession, launch: Launch, found: LtiContext | None, platform: LtiPlatform
) -> Landing:
    """Where the person goes: a page of the app, or something to be told."""
    if found is not None and found.course_id is None:
        named = found.title or found.label or found.context_id
        return (
            "say",
            f"You're signed in, but the course “{named}” in {platform.name} hasn't "
            "been connected to a course here yet. Ask an administrator to connect it.",
        )
    activity = activity_of(launch)
    if activity is None:
        return ("go", "/")
    event = (
        await session.exec(
            select(CourseEvent)
            .join(CourseEventSlug, col(CourseEventSlug.course_event_id) == col(CourseEvent.id))
            .where(col(CourseEventSlug.slug) == activity)
        )
    ).first()
    if event is None:
        return ("say", f"This link names an activity, “{activity}”, that doesn't exist here.")
    if found is not None and event.course_id != found.course_id:
        return ("say", f"This link names an activity, “{activity}”, from another course.")
    return ("go", "/app/?" + urlencode({"activity": activity}))
