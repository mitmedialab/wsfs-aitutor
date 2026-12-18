"""Administering LTI: the addresses to give an LMS, the LMSs registered, and
which of their courses are connected to courses here. See `LTI.md`."""

from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel, field_validator
from sqlalchemy import delete
from sqlmodel import col, select

from database.models.course import Course
from database.sqlmodel_utils.associations import ID
from lti.models import LtiContext, LtiDeployment, LtiPerson, LtiPlatform
from mode import dev_mode
from routes.admin.auth import admin_prefix
from routes.dependencies import PlatformAdminIDDependency, DBSessionDependency
from routes.lti import urls
from utils.base58 import decode_uuid, encode_uuid

router = APIRouter(prefix=admin_prefix + "/lti")


class LtiTool(BaseModel):
    """What an LMS's administrator enters when registering this tool."""

    login_url: str
    launch_url: str
    jwks_url: str


class LtiPlatformEntry(BaseModel):
    """A registered LMS, as the admin page shows and edits it. Fields are
    those of `lti.models.LtiPlatform`; blanks are refused (422)."""

    id: str | None = None
    """Absent to register a new platform; present to change one."""
    name: str
    issuer: str
    client_id: str
    auth_url: str
    """Must be https, except in development."""
    jwks_url: str
    """Must be https, except in development."""
    deployments: list[str]
    """Its deployment ids: at least one. Saving replaces them all."""
    trust_email: bool = False
    """See `LtiPlatform.trust_email`."""

    @field_validator("name", "issuer", "client_id", "auth_url", "jwks_url")
    @classmethod
    def _require_filled(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("must not be blank")
        return value

    @field_validator("auth_url", "jwks_url")
    @classmethod
    def _web(cls, value: str) -> str:
        # The keyset is what every launch is checked against, so it must come
        # over a connection nobody between can change. Plain http only in
        # development, for an LMS on this machine.
        if not value.startswith(("https://", "http://") if dev_mode else ("https://",)):
            raise ValueError("must be an https address" + (" (or http, in development)" if dev_mode else ""))
        return value

    @field_validator("deployments")
    @classmethod
    def _deployments(cls, value: list[str]) -> list[str]:
        deployments = sorted({deployment.strip() for deployment in value if deployment.strip()})
        if not deployments:
            raise ValueError("at least one deployment id is needed")
        return deployments


class LtiContextEntry(BaseModel):
    """A course in an LMS that has launched this tool (`LtiContext`)."""

    id: str
    platform_id: str
    platform: str
    """The platform's name."""
    deployment_id: str
    context_id: str
    """The course's id in the LMS."""
    title: str | None
    label: str | None
    course_id: str | None
    """The course here it is connected to; null until an admin connects it."""
    last_launch_at: datetime


class LtiOverview(BaseModel):
    tool: LtiTool
    platforms: list[LtiPlatformEntry]
    """By name."""
    contexts: list[LtiContextEntry]
    """Most recently launched first."""


class ConnectContext(BaseModel):
    id: str
    course_id: str | None = None
    """The course here; none (null, or left out) disconnects."""


@router.get("", operation_id="admin.lti")
async def get_lti_overview(db_session: DBSessionDependency, user_id: PlatformAdminIDDependency) -> LtiOverview:
    """Everything the LTI panel shows: this tool's addresses, the platforms
    registered, and the LMS courses that have launched it."""
    platforms = (await db_session.exec(select(LtiPlatform).order_by(col(LtiPlatform.name)))).all()
    deployments: dict = {}
    for row in (await db_session.exec(select(LtiDeployment))).all():
        deployments.setdefault(row.platform_id, []).append(row.deployment_id)
    platform_names = {platform.id: platform.name for platform in platforms}
    contexts = (
        await db_session.exec(select(LtiContext).order_by(col(LtiContext.last_launch_at).desc()))
    ).all()
    return LtiOverview(
        tool=LtiTool(**urls()),
        platforms=[
            # As stored, not as an admin must enter it: a platform left with no
            # deployment is listed, to be fixed, rather than break the page.
            LtiPlatformEntry.model_construct(
                id=encode_uuid(platform.id),
                name=platform.name,
                issuer=platform.issuer,
                client_id=platform.client_id,
                auth_url=platform.auth_url,
                jwks_url=platform.jwks_url,
                deployments=sorted(deployments.get(platform.id, [])),
                trust_email=platform.trust_email,
            )
            for platform in platforms
        ],
        contexts=[
            LtiContextEntry(
                id=encode_uuid(context.id),
                platform_id=encode_uuid(context.platform_id),
                platform=platform_names.get(context.platform_id, "?"),
                deployment_id=context.deployment_id,
                context_id=context.context_id,
                title=context.title,
                label=context.label,
                course_id=encode_uuid(context.course_id) if context.course_id else None,
                last_launch_at=context.last_launch_at,
            )
            for context in contexts
        ],
    )


def _id(public_id: str, what: str):
    try:
        return decode_uuid(public_id)
    except Exception:  # noqa: BLE001 -- not an id is the same as not found
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"No such {what}.")


async def _in_use(db_session: DBSessionDependency, platform_id: ID) -> bool:
    for table in (LtiPerson, LtiContext):
        if (await db_session.exec(select(table.id).where(col(table.platform_id) == platform_id))).first():
            return True
    return False


@router.post("/platform", operation_id="admin.lti.platform.save")
async def save_platform(
    body: LtiPlatformEntry, db_session: DBSessionDependency, user_id: PlatformAdminIDDependency
) -> LtiPlatformEntry:
    """Register a platform, or change one (with `id`); answers it with its id.

    409 if another platform has the same issuer and client id, or if this
    one's would change after people or courses have launched from it.
    """
    clash = (
        await db_session.exec(
            select(LtiPlatform.id)
            .where(col(LtiPlatform.issuer) == body.issuer)
            .where(col(LtiPlatform.client_id) == body.client_id)
        )
    ).first()
    if body.id is None:
        if clash is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="A platform with this issuer and client id is already registered.",
            )
        platform = LtiPlatform(
            name=body.name,
            issuer=body.issuer,
            client_id=body.client_id,
            auth_url=body.auth_url,
            jwks_url=body.jwks_url,
            trust_email=body.trust_email,
        )
        db_session.add(platform)
    else:
        platform = await db_session.get(LtiPlatform, _id(body.id, "platform"))
        if platform is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="No such platform.")
        if clash is not None and clash != platform.id:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Another platform has this issuer and client id.",
            )
        if (body.issuer, body.client_id) != (platform.issuer, platform.client_id) and await _in_use(
            db_session, platform.id
        ):
            # Its people and courses are ids in THAT platform: under another
            # issuer, user 57 there would sign in as user 57 here.
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="People and courses have launched from this platform, so its issuer and "
                "client id can't change: they say which LMS those are in. Register the other "
                "LMS as a new platform.",
            )
        platform.name, platform.issuer, platform.client_id = body.name, body.issuer, body.client_id
        platform.auth_url, platform.jwks_url = body.auth_url, body.jwks_url
        platform.trust_email = body.trust_email
        db_session.add(platform)
        await db_session.exec(delete(LtiDeployment).where(col(LtiDeployment.platform_id) == platform.id))
    await db_session.flush()
    for deployment in body.deployments:
        db_session.add(LtiDeployment(platform_id=platform.id, deployment_id=deployment))
    await db_session.commit()
    return body.model_copy(update={"id": encode_uuid(platform.id)})


@router.delete("/platform", operation_id="admin.lti.platform.delete", status_code=204)
async def delete_platform(id: str, db_session: DBSessionDependency, user_id: PlatformAdminIDDependency):
    """Unregister a platform. Its launches stop working; the accounts its
    launches made stay, with their work."""
    platform = await db_session.get(LtiPlatform, _id(id, "platform"))
    if platform is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="No such platform.")
    await db_session.delete(platform)
    await db_session.commit()


@router.post("/context", operation_id="admin.lti.context.connect", status_code=204)
async def connect_context(
    body: ConnectContext, db_session: DBSessionDependency, user_id: PlatformAdminIDDependency
):
    """Connect a platform's course to a course here, or disconnect it."""
    lti_context = await db_session.get(LtiContext, _id(body.id, "course in a platform"))
    if lti_context is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="No such course in a platform.")
    if body.course_id is None:
        lti_context.course_id = None
    else:
        course = await db_session.get(Course, _id(body.course_id, "course"))
        if course is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="No such course.")
        lti_context.course_id = course.id
    db_session.add(lti_context)
    await db_session.commit()
