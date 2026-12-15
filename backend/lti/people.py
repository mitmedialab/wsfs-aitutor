"""Who a launch signs in, and where it lands.

WHO. A platform's user is its `sub`, linked once to an account here
(`LtiPerson`). On a first launch:

- an email the platform sends that belongs to an ADMIN's account is refused.
  An administrator signs in directly, never through a course.
- an email that belongs to anybody else's account is matched to it only if
  the platform is trusted to say whose email is whose (`trust_email`, off
  until an administrator turns it on). Off, the launch is refused rather than
  given a second account, so nobody's work is split across two.
- otherwise an account is made. Its email is the platform's, or, if the
  platform sends none, a made-up address that cannot receive mail
  (`lti-…@lti.invalid`).

WHAT ROLE. A new account is a `student`, whatever roles the launch names. A
role here is one per account, not one per course, and anything above student
holds in every course: it sees a course's activities before their dates, and
opens any shared workspace by its link. So being an Instructor in one LMS
course, or a Teaching Assistant, must not make somebody one here in every
other; an administrator raises a role, as for any account. A launch never
changes an account's role.

WHERE. The launch's course in the platform (its *context*) is remembered,
and enrols people only once an administrator has connected it to a course
here. The link's custom parameter `activity` (or an `activity` in the URL the
link targets) names the course event to open.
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
from lti.launch import Launch, Refused
from lti.models import LtiContext, LtiPerson, LtiPlatform
from utils.time import now

def made_up_email(platform: LtiPlatform, sub: str) -> str:
    digest = hashlib.sha256(f"{platform.id}:{sub}".encode()).hexdigest()[:24]
    return f"lti-{digest}@lti.invalid"


async def _linked(session: AsyncSession, platform: LtiPlatform, sub: str) -> User | None:
    return (
        await session.exec(
            select(User)
            .join(LtiPerson, col(LtiPerson.user_id) == col(User.id))
            .where(col(LtiPerson.platform_id) == platform.id)
            .where(col(LtiPerson.sub) == sub)
        )
    ).first()


async def person(session: AsyncSession, platform: LtiPlatform, launch: Launch) -> User:
    """The account this launch signs in, made or matched on a first launch."""
    found = await _linked(session, platform, launch.sub)
    if found is not None:
        return found

    email = launch.email.strip().lower() if launch.email else None
    # Sign-in lowercases emails, but an account made another way may not have:
    # every account the email could mean is considered, whatever its case.
    matches = (
        (await session.exec(select(User).where(func.lower(User.email) == email))).all() if email else []
    )
    if any(match.role == "admin" for match in matches):
        raise Refused(
            "Your email belongs to an administrator's account here, which can't be "
            "signed in to from a course. Sign in to this site directly.",
            403,
        )
    if len(matches) > 1:
        raise Refused(
            "More than one account here has your email. Ask an administrator to sort them out.",
            409,
        )
    existing = matches[0] if matches else None
    if existing is not None:
        if not platform.trust_email:
            raise Refused(
                "An account with your email already exists here. Ask an administrator to "
                f"let {platform.name} sign you in to it.",
                409,
            )
        user = existing
    else:
        user = User(email=email or made_up_email(platform, launch.sub), role="student")
        session.add(user)
    session.add(LtiPerson(platform_id=platform.id, sub=launch.sub, user_id=user.id))
    try:
        await session.commit()
    except IntegrityError:
        # The same person's first launch, twice at once: the other one won.
        await session.rollback()
        found = await _linked(session, platform, launch.sub)
        if found is None:
            raise
        return found
    await session.refresh(user)
    return user


async def context(session: AsyncSession, platform: LtiPlatform, launch: Launch) -> LtiContext | None:
    """The launch's course in the platform, remembered (with its latest title)."""
    if launch.context_id is None:
        return None
    found = (
        await session.exec(
            select(LtiContext)
            .where(col(LtiContext.platform_id) == platform.id)
            .where(col(LtiContext.context_id) == launch.context_id)
        )
    ).first()
    if found is None:
        found = LtiContext(platform_id=platform.id, context_id=launch.context_id)
    found.title = launch.context_title or found.title
    found.label = launch.context_label or found.label
    found.last_launch_at = now()
    session.add(found)
    try:
        await session.commit()
    except IntegrityError:
        await session.rollback()
        return await context(session, platform, launch)
    await session.refresh(found)
    return found


async def enrol(session: AsyncSession, user: User, course_id) -> None:
    enrolled = (
        await session.exec(
            select(CourseEnrollment.id)
            .where(col(CourseEnrollment.user_id) == user.id)
            .where(col(CourseEnrollment.course_id) == course_id)
        )
    ).first()
    if enrolled is None:
        session.add(CourseEnrollment(user_id=user.id, course_id=course_id))
        try:
            await session.commit()
        except IntegrityError:
            await session.rollback()


def activity_of(launch: Launch) -> str | None:
    """The course event the link names: its `activity` custom parameter, or
    an `activity` in the URL it targets."""
    named = launch.custom.get("activity", "").strip()
    if named:
        return named
    query = parse_qs(urlsplit(launch.target_link_uri).query)
    return (query.get("activity") or [None])[0] or None


Landing = tuple[Literal["go"], str] | tuple[Literal["say"], str]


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
